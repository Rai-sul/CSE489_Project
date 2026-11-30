-- Purpose: give every pool one stored stop order, guard it when riders join,
-- and record stop progress during the trip.
--
-- The backend chooses the order from OSRM road times (poolMatching.service.ts).
-- These functions only check it under the pool's row lock, so a join can never
-- save an order that misses a rider who joined or left a moment earlier. A
-- leaving rider's stops are removed by a trigger, which covers every leave
-- path in the same transaction.
--
-- Rollout: apply this by hand in the SQL editor (the live project is not
-- baselined: never `db push`), then deploy the backend that calls the new
-- signatures. Joins fail in between, so do both back to back. The old
-- 3-argument atomic_join_pool is dropped because it took the user id as an
-- argument and was callable with the anon key.
--
-- Every function here is backend-only. Supabase grants EXECUTE on new
-- functions to anon and authenticated by default, hence the explicit REVOKEs.
-- search_path includes "extensions" because PostGIS may live there and the
-- calc_geography trigger fires on every pools/rides UPDATE.

-- Column --------------------------------------------------------------------

ALTER TABLE public.pools ADD COLUMN stop_order JSONB;

COMMENT ON COLUMN public.pools.stop_order IS
  'Planned stops [{ride_id, type: PICKUP|DROPOFF, done_at?}]. Written by the backend on create, join and advance assignment; done_at by mark_pool_stop_done; a leaving rider''s stops are removed by trg_pool_members_drop_stops.';

-- Helpers -------------------------------------------------------------------

-- Pools without an order: every pickup by join time, then every drop-off.
CREATE FUNCTION public.default_stop_order(p_pool_id UUID)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $fn$
  SELECT COALESCE(jsonb_agg(s.item ORDER BY s.phase, s.joined_at, s.ride_id), '[]'::jsonb)
  FROM (
    SELECT 1 AS phase, m.joined_at, m.ride_id,
           jsonb_build_object('ride_id', m.ride_id, 'type', 'PICKUP') AS item
    FROM pool_members m WHERE m.pool_id = p_pool_id AND m.left_at IS NULL
    UNION ALL
    SELECT 2, m.joined_at, m.ride_id,
           jsonb_build_object('ride_id', m.ride_id, 'type', 'DROPOFF')
    FROM pool_members m WHERE m.pool_id = p_pool_id AND m.left_at IS NULL
  ) s;
$fn$;

-- Keeps only the two fields the backend owns; progress starts empty.
CREATE FUNCTION public.clean_stop_order(p_stop_order JSONB)
RETURNS JSONB
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('ride_id', t.item->>'ride_id', 'type', t.item->>'type') ORDER BY t.ord), '[]'::jsonb)
  FROM jsonb_array_elements(p_stop_order) WITH ORDINALITY AS t(item, ord);
$fn$;

-- True when the order lists exactly p_ride_ids, each pickup once and before
-- its single drop-off.
CREATE FUNCTION public.stop_order_matches(p_stop_order JSONB, p_ride_ids UUID[])
RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE
SET search_path = public, pg_temp
AS $fn$
DECLARE
  v_item JSONB;
  v_ride UUID;
  v_picked UUID[] := '{}';
  v_dropped UUID[] := '{}';
  v_wanted INTEGER := COALESCE(cardinality(p_ride_ids), 0);
BEGIN
  IF p_stop_order IS NULL OR jsonb_typeof(p_stop_order) IS DISTINCT FROM 'array' OR v_wanted = 0 THEN
    RETURN FALSE;
  END IF;
  IF (SELECT COUNT(DISTINCT r) FROM unnest(p_ride_ids) AS r) <> v_wanted THEN
    RETURN FALSE;
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_stop_order) LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object'
       OR COALESCE(v_item->>'ride_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN FALSE;
    END IF;
    v_ride := (v_item->>'ride_id')::uuid;
    IF NOT (v_ride = ANY (p_ride_ids)) THEN
      RETURN FALSE;
    END IF;
    IF v_item->>'type' = 'PICKUP' THEN
      IF v_ride = ANY (v_picked) THEN RETURN FALSE; END IF;
      v_picked := array_append(v_picked, v_ride);
    ELSIF v_item->>'type' = 'DROPOFF' THEN
      IF NOT (v_ride = ANY (v_picked)) OR v_ride = ANY (v_dropped) THEN RETURN FALSE; END IF;
      v_dropped := array_append(v_dropped, v_ride);
    ELSE
      RETURN FALSE;
    END IF;
  END LOOP;

  RETURN cardinality(v_picked) = v_wanted AND cardinality(v_dropped) = v_wanted;
END;
$fn$;

-- Pools already running get the default order, so trip screens and stop
-- progress work for them too.
UPDATE public.pools
SET stop_order = public.default_stop_order(id)
WHERE stop_order IS NULL
  AND deleted_at IS NULL
  AND status IN ('SCHEDULED', 'WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER', 'DRIVER_ASSIGNED', 'READY_TO_START', 'STARTED');

-- Join ----------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.atomic_join_pool(uuid, uuid, uuid);

-- Join a pool: instant rider, or an instant rider backfilling a confirmed
-- advance pool. Every condition is re-checked under the pool's row lock using
-- server time, so a stale search result can never be replayed into a join.
CREATE FUNCTION public.atomic_join_pool(
  p_pool_id UUID,
  p_user_id UUID,
  p_ride_id UUID,
  p_stop_order JSONB,
  p_join_window_seconds INTEGER
) RETURNS JSON AS $fn$
DECLARE
  v_pool RECORD;
  v_ride RECORD;
  v_member_id UUID;
  v_new_count INTEGER;
  v_user_gender TEXT;
  v_now TIMESTAMPTZ := NOW();
  v_join_type TEXT := 'MATCHED';
  v_confirmed_at TIMESTAMPTZ := NULL;
  v_ride_ids UUID[];
  v_order JSONB;
BEGIN
  IF p_join_window_seconds IS NULL OR p_join_window_seconds <= 0 THEN
    RAISE EXCEPTION 'INVALID_ARGUMENT: p_join_window_seconds must be positive';
  END IF;

  SELECT * INTO v_pool FROM pools WHERE id = p_pool_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'POOL_NOT_FOUND: Pool does not exist';
  END IF;

  IF v_pool.status NOT IN ('WAITING_FOR_RIDERS', 'WAITING_FOR_DRIVER', 'SCHEDULED') THEN
    RAISE EXCEPTION 'POOL_NO_LONGER_JOINABLE: Pool is no longer accepting riders';
  END IF;

  IF v_pool.is_advance THEN
    -- Advance pools open to instant riders only inside the Active Pickup
    -- Range: from the moment 2 members confirmed until the pickup time.
    IF v_pool.active_range_start_at IS NULL
       OR v_now < v_pool.active_range_start_at
       OR v_now >= v_pool.scheduled_pickup_at THEN
      RAISE EXCEPTION 'POOL_NO_LONGER_ACTIVE: Advance pool is outside its active pickup range';
    END IF;
    -- Tapping Join on an already-confirmed pool is itself the confirmation.
    v_join_type := 'BACKFILL';
    v_confirmed_at := v_now;
  ELSIF v_pool.status = 'WAITING_FOR_RIDERS'
        AND v_now >= v_pool.created_at + make_interval(secs => p_join_window_seconds) THEN
    -- An instant pool's search window has run out; the lookup timer is about
    -- to cancel it or hand it to drivers.
    RAISE EXCEPTION 'POOL_NO_LONGER_JOINABLE: The pool''s search window has closed';
  END IF;

  IF v_pool.current_passengers >= v_pool.max_passengers THEN
    RAISE EXCEPTION 'POOL_FULL: Pool has reached maximum capacity';
  END IF;

  -- pool_members keeps one row per rider and pool (UNIQUE), so a rider who
  -- left can't come back either: say so instead of failing on the key.
  IF EXISTS (SELECT 1 FROM pool_members WHERE pool_id = p_pool_id AND user_id = p_user_id) THEN
    RAISE EXCEPTION 'ALREADY_IN_POOL: User is already in this pool or has left it';
  END IF;

  -- A cancelled or finished ride never joins: the app cancels the ride of a
  -- join it gave up on, and a slow join must not bring it back.
  SELECT user_id, vehicle_type, pool_id, status INTO v_ride FROM rides WHERE id = p_ride_id FOR UPDATE;
  IF NOT FOUND OR v_ride.user_id IS DISTINCT FROM p_user_id OR v_ride.pool_id IS NOT NULL
     OR v_ride.status IN ('CANCELLED', 'COMPLETED') THEN
    RAISE EXCEPTION 'RIDE_NOT_AVAILABLE: Ride does not belong to the user, is already in a pool, or has ended';
  END IF;
  IF v_ride.vehicle_type IS DISTINCT FROM v_pool.vehicle_type THEN
    RAISE EXCEPTION 'VEHICLE_TYPE_MISMATCH: The ride needs a different vehicle';
  END IF;

  -- Gender restriction is checked against the stored profile, never against
  -- a flag supplied by the client.
  IF v_pool.gender_restriction = 'FEMALE_ONLY' THEN
    SELECT gender INTO v_user_gender FROM users WHERE id = p_user_id;
    IF v_user_gender IS DISTINCT FROM 'FEMALE' THEN
      RAISE EXCEPTION 'GENDER_NOT_COMPATIBLE: Pool is restricted to female riders';
    END IF;
  END IF;

  -- The order must cover exactly who is in the pool right now plus the new
  -- ride. If someone joined or left since the backend planned it, refuse.
  SELECT array_agg(ride_id) INTO v_ride_ids FROM pool_members WHERE pool_id = p_pool_id AND left_at IS NULL;
  IF NOT public.stop_order_matches(p_stop_order, COALESCE(v_ride_ids, '{}') || p_ride_id) THEN
    RAISE EXCEPTION 'POOL_CHANGED: The pool changed while you were joining';
  END IF;
  v_order := public.clean_stop_order(p_stop_order);

  v_member_id := gen_random_uuid();
  v_new_count := v_pool.current_passengers + 1;

  INSERT INTO pool_members (id, pool_id, user_id, ride_id, join_type, joined_at, confirmed_at)
  VALUES (v_member_id, p_pool_id, p_user_id, p_ride_id, v_join_type, v_now, v_confirmed_at);

  UPDATE pools
  SET current_passengers = v_new_count,
      stop_order = v_order,
      status = CASE
                 WHEN is_advance THEN status
                 WHEN v_new_count >= max_passengers THEN 'WAITING_FOR_DRIVER'::text
                 ELSE status
               END,
      updated_at = v_now
  WHERE id = p_pool_id;

  UPDATE rides SET pool_id = p_pool_id, status = 'WAITING_FOR_DRIVER', updated_at = v_now WHERE id = p_ride_id;

  RETURN json_build_object(
    'success', true,
    'member_id', v_member_id,
    'current_passengers', v_new_count,
    'pool_status', CASE
                     WHEN v_pool.is_advance THEN v_pool.status
                     WHEN v_new_count >= v_pool.max_passengers THEN 'WAITING_FOR_DRIVER'
                     ELSE v_pool.status
                   END,
    'stop_order', v_order
  );
END;
$fn$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp;

-- Advance auto-assignment ----------------------------------------------------

DROP FUNCTION IF EXISTS public.atomic_assign_advance_booking(uuid, uuid, uuid, timestamptz, integer, integer, integer);

-- Route compatibility is decided by the matching engine; this function owns
-- what must hold under a lock: seats, trusted gender, the pool-wide pickup
-- span, the confirmation schedule, and now the stop order.
CREATE FUNCTION public.atomic_assign_advance_booking(
  p_pool_id UUID,
  p_user_id UUID,
  p_ride_id UUID,
  p_scheduled_pickup_at TIMESTAMPTZ,
  p_window_seconds INTEGER,
  p_confirm_lead_seconds INTEGER,
  p_confirm_window_seconds INTEGER,
  p_stop_order JSONB
) RETURNS JSON AS $fn$
DECLARE
  v_pool RECORD;
  v_member_id UUID;
  v_new_count INTEGER;
  v_user_gender TEXT;
  v_now TIMESTAMPTZ := NOW();
  v_earliest TIMESTAMPTZ;
  v_latest TIMESTAMPTZ;
  v_opens_at TIMESTAMPTZ;
  v_ride_ids UUID[];
BEGIN
  SELECT * INTO v_pool FROM pools WHERE id = p_pool_id AND deleted_at IS NULL FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'POOL_NOT_FOUND: Pool does not exist';
  END IF;

  IF NOT v_pool.is_advance OR v_pool.status <> 'SCHEDULED' THEN
    RAISE EXCEPTION 'POOL_NO_LONGER_JOINABLE: Pool is not gathering advance bookings';
  END IF;

  -- Once the confirmation step has opened, the pool is heading for dispatch.
  -- A new advance booking starts its own pool rather than one about to leave.
  IF v_pool.confirmation_opens_at IS NOT NULL AND v_now >= v_pool.confirmation_opens_at THEN
    RAISE EXCEPTION 'POOL_NO_LONGER_JOINABLE: Pool has entered its confirmation window';
  END IF;

  IF v_pool.current_passengers >= v_pool.max_passengers THEN
    RAISE EXCEPTION 'POOL_FULL: Pool has reached maximum capacity';
  END IF;

  -- One pool_members row per rider and pool: a booking released from this
  -- pool (e.g. by an edit) can't be assigned to it again.
  IF EXISTS (SELECT 1 FROM pool_members WHERE pool_id = p_pool_id AND user_id = p_user_id) THEN
    RAISE EXCEPTION 'ALREADY_IN_POOL: User is already in this pool or has left it';
  END IF;

  IF v_pool.gender_restriction = 'FEMALE_ONLY' THEN
    SELECT gender INTO v_user_gender FROM users WHERE id = p_user_id;
    IF v_user_gender IS DISTINCT FROM 'FEMALE' THEN
      RAISE EXCEPTION 'GENDER_NOT_COMPATIBLE: Pool is restricted to female riders';
    END IF;
  END IF;

  -- The pool-wide pickup span, including the incoming booking, must fit the
  -- configured window. 8:00 plus 8:30 is allowed; 8:00 plus 8:35 is not.
  SELECT LEAST(MIN(scheduled_pickup_at), p_scheduled_pickup_at),
         GREATEST(MAX(scheduled_pickup_at), p_scheduled_pickup_at)
    INTO v_earliest, v_latest
  FROM pool_members
  WHERE pool_id = p_pool_id AND left_at IS NULL AND scheduled_pickup_at IS NOT NULL;

  v_earliest := COALESCE(v_earliest, p_scheduled_pickup_at);
  v_latest := COALESCE(v_latest, p_scheduled_pickup_at);

  IF EXTRACT(EPOCH FROM (v_latest - v_earliest)) > p_window_seconds THEN
    RAISE EXCEPTION 'PICKUP_WINDOW_EXCEEDED: Pickup times span more than the allowed window';
  END IF;

  SELECT array_agg(ride_id) INTO v_ride_ids FROM pool_members WHERE pool_id = p_pool_id AND left_at IS NULL;
  IF NOT public.stop_order_matches(p_stop_order, COALESCE(v_ride_ids, '{}') || p_ride_id) THEN
    RAISE EXCEPTION 'POOL_CHANGED: The pool changed while the booking was being assigned';
  END IF;

  v_member_id := gen_random_uuid();
  v_new_count := v_pool.current_passengers + 1;
  v_opens_at := v_earliest - make_interval(secs => p_confirm_lead_seconds);

  INSERT INTO pool_members (id, pool_id, user_id, ride_id, join_type, joined_at, scheduled_pickup_at)
  VALUES (v_member_id, p_pool_id, p_user_id, p_ride_id, 'ADVANCE', v_now, p_scheduled_pickup_at);

  UPDATE pools
  SET current_passengers = v_new_count,
      stop_order = public.clean_stop_order(p_stop_order),
      scheduled_pickup_at = v_earliest,
      scheduled_window_end_at = v_latest,
      confirmation_opens_at = v_opens_at,
      confirmation_deadline_at = v_opens_at + make_interval(secs => p_confirm_window_seconds),
      updated_at = v_now
  WHERE id = p_pool_id;

  UPDATE rides SET pool_id = p_pool_id, status = 'MATCHED', updated_at = v_now WHERE id = p_ride_id;

  RETURN json_build_object(
    'success', true,
    'member_id', v_member_id,
    'current_passengers', v_new_count,
    'scheduled_pickup_at', v_earliest,
    'scheduled_window_end_at', v_latest
  );
END;
$fn$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp;

-- Leaving -------------------------------------------------------------------

-- Every path that marks a member as gone (atomic_leave_pool, advance booking
-- edits and cancellations, unconfirmed riders at the deadline, cancelled
-- pools) sets left_at, so this one trigger keeps the order in step. Removing
-- stops never breaks the remaining riders' limits. SECURITY DEFINER so the
-- update also happens when the caller could not write the pool row itself.
CREATE FUNCTION public.drop_left_member_stops()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $fn$
BEGIN
  UPDATE pools
  SET stop_order = (
    SELECT COALESCE(jsonb_agg(t.item ORDER BY t.ord), '[]'::jsonb)
    FROM jsonb_array_elements(stop_order) WITH ORDINALITY AS t(item, ord)
    WHERE t.item->>'ride_id' IS DISTINCT FROM NEW.ride_id::text
  )
  -- A stop_order that isn't a list is left alone rather than failing the leave.
  WHERE id = NEW.pool_id AND jsonb_typeof(stop_order) = 'array';
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER trg_pool_members_drop_stops
  AFTER UPDATE OF left_at ON public.pool_members
  FOR EACH ROW
  WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL)
  EXECUTE FUNCTION public.drop_left_member_stops();

-- Stop progress -------------------------------------------------------------

-- The driver marks one stop done. The first pickup starts the trip. A rider
-- is dropped off only after being picked up. Marking a stop twice keeps the
-- first time, so a double tap is harmless. The order is read the way the
-- backend shows it (smartRoute.service.ts): the stored one when it lists
-- exactly the active riders, else the default order with the times already
-- recorded carried over.
CREATE FUNCTION public.mark_pool_stop_done(
  p_pool_id UUID,
  p_driver_id UUID,
  p_ride_id UUID,
  p_type TEXT
) RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $fn$
DECLARE
  v_pool RECORD;
  v_order JSONB;
  v_stored JSONB;
  v_ride_ids UUID[];
  v_now TIMESTAMPTZ := NOW();
  v_starts BOOLEAN;
BEGIN
  IF p_type IS NULL OR p_type NOT IN ('PICKUP', 'DROPOFF') THEN
    RAISE EXCEPTION 'INVALID_STOP: Stop type must be PICKUP or DROPOFF';
  END IF;

  SELECT * INTO v_pool FROM pools
  WHERE id = p_pool_id AND driver_id = p_driver_id AND deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'POOL_NOT_FOUND: No such pool for this driver';
  END IF;
  IF v_pool.status NOT IN ('READY_TO_START', 'STARTED') THEN
    RAISE EXCEPTION 'POOL_NOT_ACTIVE: The trip is not in progress';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pool_members WHERE pool_id = p_pool_id AND ride_id = p_ride_id AND left_at IS NULL) THEN
    RAISE EXCEPTION 'STOP_NOT_FOUND: The rider is not in this pool';
  END IF;

  -- A NULL, malformed or out-of-date order reads as the default one.
  v_stored := CASE WHEN jsonb_typeof(v_pool.stop_order) = 'array' THEN v_pool.stop_order ELSE '[]'::jsonb END;
  SELECT array_agg(ride_id) INTO v_ride_ids FROM pool_members WHERE pool_id = p_pool_id AND left_at IS NULL;
  IF public.stop_order_matches(public.clean_stop_order(v_stored), v_ride_ids) THEN
    v_order := v_stored;
  ELSE
    SELECT jsonb_agg(
             CASE WHEN done.at IS NULL THEN d.item ELSE d.item || jsonb_build_object('done_at', done.at) END
             ORDER BY d.ord)
      INTO v_order
    FROM jsonb_array_elements(public.default_stop_order(p_pool_id)) WITH ORDINALITY AS d(item, ord)
    LEFT JOIN LATERAL (
      SELECT s.item->'done_at' AS at
      FROM jsonb_array_elements(v_stored) AS s(item)
      WHERE s.item->>'ride_id' = d.item->>'ride_id' AND s.item->>'type' = d.item->>'type'
        AND s.item->>'done_at' IS NOT NULL
      LIMIT 1
    ) AS done ON TRUE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_order) AS t(item)
    WHERE t.item->>'ride_id' = p_ride_id::text AND t.item->>'type' = p_type
  ) THEN
    RAISE EXCEPTION 'STOP_NOT_FOUND: The stop is not in this pool''s order';
  END IF;

  -- done_at: null (JSON) is not done.
  IF p_type = 'DROPOFF' AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_order) AS t(item)
    WHERE t.item->>'ride_id' = p_ride_id::text AND t.item->>'type' = 'PICKUP' AND t.item->>'done_at' IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'PICKUP_NOT_DONE: Pick the rider up before dropping them off';
  END IF;

  SELECT jsonb_agg(
           CASE
             WHEN t.item->>'ride_id' = p_ride_id::text AND t.item->>'type' = p_type AND t.item->>'done_at' IS NULL
               THEN t.item || jsonb_build_object('done_at', v_now)
             ELSE t.item
           END
           ORDER BY t.ord)
    INTO v_order
  FROM jsonb_array_elements(v_order) WITH ORDINALITY AS t(item, ord);

  v_starts := p_type = 'PICKUP' AND v_pool.status = 'READY_TO_START';

  UPDATE pools
  SET stop_order = v_order,
      status = CASE WHEN v_starts THEN 'STARTED' ELSE status END,
      started_at = CASE WHEN v_starts THEN v_now ELSE started_at END,
      updated_at = v_now
  WHERE id = p_pool_id;

  IF p_type = 'PICKUP' THEN
    UPDATE rides
    SET status = 'IN_PROGRESS', started_at = COALESCE(started_at, v_now), updated_at = v_now
    WHERE id = p_ride_id AND status NOT IN ('IN_PROGRESS', 'COMPLETED', 'CANCELLED');
  ELSE
    UPDATE rides
    SET status = 'COMPLETED', completed_at = COALESCE(completed_at, v_now), updated_at = v_now
    WHERE id = p_ride_id AND status NOT IN ('COMPLETED', 'CANCELLED');
  END IF;

  RETURN json_build_object(
    'success', true,
    'pool_status', CASE WHEN v_starts THEN 'STARTED' ELSE v_pool.status END,
    'stop_order', v_order
  );
END;
$fn$;

-- Grants --------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.default_stop_order(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clean_stop_order(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.stop_order_matches(jsonb, uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.drop_left_member_stops() FROM PUBLIC, anon, authenticated;

-- The pool functions take user and ride ids as arguments and run with the
-- owner's rights, so only the backend (service_role) may call them.
REVOKE ALL ON FUNCTION public.atomic_join_pool(uuid, uuid, uuid, jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_join_pool(uuid, uuid, uuid, jsonb, integer) TO service_role;

REVOKE ALL ON FUNCTION public.atomic_assign_advance_booking(uuid, uuid, uuid, timestamptz, integer, integer, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_assign_advance_booking(uuid, uuid, uuid, timestamptz, integer, integer, integer, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.mark_pool_stop_done(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_pool_stop_done(uuid, uuid, uuid, text) TO service_role;

REVOKE ALL ON FUNCTION public.atomic_leave_pool(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_leave_pool(uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.atomic_accept_pool(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_accept_pool(uuid, uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.atomic_confirm_advance_member(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_confirm_advance_member(uuid, uuid) TO service_role;
