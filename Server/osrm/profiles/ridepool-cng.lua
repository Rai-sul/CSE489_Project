-- RidePool CNG profile: the car rules, and never the ways CNGs are banned
-- from (tagged motorcycle=no, e.g. the Dhaka Elevated Expressway).
local car = require('car')
local ridepool = require('ridepool_rules')

function setup()
  return ridepool.setup(car.setup(), { skip_motorcycle_no = true })
end

function process_way(profile, way, result, relations)
  ridepool.process_way(car.process_way, profile, way, result, relations)
end

return {
  setup = setup,
  process_way = process_way,
  process_node = car.process_node,
  process_turn = car.process_turn,
}
