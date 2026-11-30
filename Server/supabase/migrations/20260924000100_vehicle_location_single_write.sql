-- Purpose: save a driver's GPS ping in one UPDATE, and make
-- update_vehicle_location() callable by the backend only.
--
-- The backend used to call this function and then write the H3 indexes in a
-- second UPDATE. Every UPDATE on vehicle_locations is a Realtime event, so
-- riders watching the car received each ping twice. The H3 values now travel
-- with the ping. They are optional: when omitted the stored values are kept,
-- so a backend deployed before this migration keeps working until it is
-- redeployed. Apply this migration first, then deploy the backend.
--
-- The function runs with its owner's rights and accepts any vehicle_id, so a
-- signed-in user must never call it directly: that would let anyone move any
-- car. Supabase grants EXECUTE on new functions to anon and authenticated by
-- default, hence the explicit REVOKE. search_path includes "extensions"
-- because PostGIS may be installed there, and the calc_geography trigger
-- fired by this UPDATE needs ST_MakePoint.

-- Adding parameters creates a new signature rather than replacing the old
-- one. With both present PostgREST cannot choose between them (PGRST203).
DROP FUNCTION IF EXISTS public.update_vehicle_location(
  uuid, double precision, double precision, double precision, double precision, timestamptz
);

-- Rejects out-of-order GPS pings, which arrive regularly on mobile networks.
CREATE FUNCTION public.update_vehicle_location(
  p_vehicle_id UUID,
  p_latitude DOUBLE PRECISION,
  p_longitude DOUBLE PRECISION,
  p_heading DOUBLE PRECISION DEFAULT 0,
  p_speed DOUBLE PRECISION DEFAULT 0,
  p_recorded_at TIMESTAMPTZ DEFAULT NOW(),
  p_h3_index_res8 VARCHAR DEFAULT NULL,
  p_h3_index_res9 VARCHAR DEFAULT NULL
) RETURNS JSON AS $fn$
DECLARE
  v_recorded_at TIMESTAMPTZ;
BEGIN
  SELECT recorded_at INTO v_recorded_at FROM vehicle_locations
  WHERE vehicle_id = p_vehicle_id AND is_active = TRUE
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('success', false, 'reason', 'VEHICLE_NOT_FOUND');
  END IF;

  IF v_recorded_at > p_recorded_at THEN
    RETURN json_build_object('success', false, 'reason', 'STALE_UPDATE', 'message', 'Location update is older than current');
  END IF;

  UPDATE vehicle_locations
  SET lat = p_latitude,
      lng = p_longitude,
      heading = p_heading,
      speed_kmh = p_speed,
      recorded_at = p_recorded_at,
      h3_index_res8 = COALESCE(p_h3_index_res8, h3_index_res8),
      h3_index_res9 = COALESCE(p_h3_index_res9, h3_index_res9)
  WHERE vehicle_id = p_vehicle_id AND is_active = TRUE;

  RETURN json_build_object('success', true, 'vehicle_id', p_vehicle_id, 'updated_at', p_recorded_at);
END;
$fn$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp;

REVOKE ALL ON FUNCTION public.update_vehicle_location(
  uuid, double precision, double precision, double precision, double precision, timestamptz, varchar, varchar
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_vehicle_location(
  uuid, double precision, double precision, double precision, double precision, timestamptz, varchar, varchar
) TO service_role;
