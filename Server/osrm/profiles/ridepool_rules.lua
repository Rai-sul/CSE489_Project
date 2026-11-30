-- Road rules RidePool's pool matching relies on, shared by the car and CNG
-- profiles. They wrap upstream car.lua (osrm-backend v26.9.0) instead of
-- copying it, so upstream fixes keep flowing in. Both files must sit next to
-- car.lua and lib/ (/opt in the osrm-backend image): see ../README.md.

local rules = {}

-- Seconds added for a U-turn. Upstream uses 20. Where a U-turn ban on a main
-- road isn't mapped, OSRM turns round where a car may not; a higher penalty
-- makes it prefer a proper turnaround. Tune it with the '[Match] search' log
-- lines, which show OSRM and Google leg seconds side by side.
rules.U_TURN_PENALTY = 60

function rules.setup(profile, options)
  -- Bangladesh drives on the left. Set it here rather than relying on the
  -- driving-side detection, so approach=curb always means the rider's side.
  profile.properties.left_hand_driving = true
  profile.properties.u_turn_penalty = rules.U_TURN_PENALTY
  profile.ridepool = options
  return profile
end

local function name_contains(way, text)
  for _, key in ipairs({ 'name', 'name:en' }) do
    local value = way:get_value_by_key(key)
    if value and string.find(value, text, 1, true) then
      return true
    end
  end
  return false
end

function rules.process_way(car_process_way, profile, way, result, relations)
  -- BRT Line 3 is a bus corridor, but OSM tags it highway=motorway with no
  -- access tags (checked 2026-09-27), so the car profile would drive on it.
  if name_contains(way, 'BRT Line 3') then
    return
  end

  -- CNGs are banned from the Dhaka Elevated Expressway. It is tagged
  -- motorcycle=no and has no toll tag, so exclude=toll can't avoid it.
  if profile.ridepool.skip_motorcycle_no and way:get_value_by_key('motorcycle') == 'no' then
    return
  end

  car_process_way(profile, way, result, relations)

  -- A pin under a flyover or the elevated expressway must snap to the road
  -- below, where a car can actually stop.
  local highway = way:get_value_by_key('highway')
  local bridge = way:get_value_by_key('bridge')
  local layer = tonumber(way:get_value_by_key('layer') or '0') or 0
  if (bridge and bridge ~= 'no') or layer > 0 or highway == 'motorway' or highway == 'motorway_link' then
    result.is_startpoint = false
  end
end

return rules
