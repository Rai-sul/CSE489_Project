-- RidePool car profile: upstream car.lua plus ridepool_rules.lua.
local car = require('car')
local ridepool = require('ridepool_rules')

function setup()
  return ridepool.setup(car.setup(), { skip_motorcycle_no = false })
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
