// Mac names like "harbor-kazoo-3907": a place, a plaything and a number. Easy to say out loud and to type on a phone,
// unlikely to collide, and too many to guess (256 × 256 × 9000 ≈ 590 million). It is the username for backup sign-in.
import { randomInt } from 'node:crypto';

export const PLACES = (
  'arcade arena attic alcove atrium avenue backyard bakery balcony bandstand barn basin bay bayou beach belfry ' +
  'bluff boardwalk boathouse bridge brook bungalow burrow butte cabin cafe camp campus canal canyon cape carnival ' +
  'castle cave cellar chalet chapel cliff cloister coast cottage courtyard cove crater creek crossing dairy dam ' +
  'delta den depot desert dock dome dune estuary fairground farm ferry field fjord foothill forest fort fountain ' +
  'foyer gallery garage garden gate gazebo geyser glacier glade glen gorge granary greenhouse grotto grove gulch ' +
  'gully hall hamlet harbor hangar hayloft heath hedge highland hill hilltop hollow inlet island isle jetty jungle ' +
  'kiosk lagoon lake landing lane lawn ledge library lighthouse lodge loft lookout marina market marsh meadow mesa ' +
  'mill mine moor motel mound museum oasis observatory orchard outpost overlook paddock palace pantry parlor ' +
  'pasture patio pavilion peak pier plain plateau plaza pond porch port prairie quarry quay ranch ravine reef ridge ' +
  'rink river riverbank road rooftop rotunda ruins runway savanna schoolyard shore skatepark slope spring square ' +
  'stable stadium station steppe strait stream studio summit swamp terrace theater thicket tower trail tundra ' +
  'tunnel valley veranda village vineyard volcano wharf woodland workshop yard zoo abbey airfield alley aqueduct ' +
  'archway backwater badlands barracks basement bazaar boulevard brewery brickyard cabana capitol causeway chamber ' +
  'cinema citadel clearing clubhouse coliseum conservatory corral corridor crag croft dell diner dockyard dojo ' +
  'dugout esplanade fairway firehouse foundry garret gulf headland helipad hermitage homestead hostel icefield inn ' +
  'junction keep kitchen knoll lakeside levee lido loggia manor mansion maze mews moat monastery nook outback ' +
  'palisade parkway pathway peninsula pergola piazza').split(' ');

export const THINGS = (
  'abacus acorn anchor anvil arrow backpack badge balloon banjo banner barrel basket baton bell bicycle blimp block ' +
  'boomerang bottle bucket bugle button buzzer camera candle canoe card carriage castanet chalk checker chime clock ' +
  'coin compass cone crayon crown cube cushion cymbal dart dial diamond dice disc domino drum easel engine envelope ' +
  'feather fiddle flag flute football frisbee gadget gavel glider glove goblet gong guitar hammock harmonica harp ' +
  'helmet hoop horn hourglass jigsaw joystick kazoo kettle key kite ladder lantern lasso lever lute magnet marble ' +
  'mask medal megaphone meteor mitten mobile monocle oar ocarina paddle paintbrush parasol pebble pennant pendulum ' +
  'periscope piano pinball pinwheel pipe piston pogo pulley puppet puzzle quiver racket radio raft rattle robot ' +
  'rocket rope rudder sail satchel scooter seesaw shovel skate sled sparkler spinner spoon sprocket spyglass stamp ' +
  'sticker stopwatch submarine surfboard tambourine teacup telescope ticket token top torch tractor trampoline ' +
  'treasure tricycle trombone trophy trumpet tuba tugboat turntable ukulele umbrella unicycle valve violin wagon ' +
  'wand whistle widget xylophone yoyo zeppelin zither accordion airship bagpipe beanbag bellows blanket bobber ' +
  'bonnet bookmark bracelet buggy bumper capsule chariot clarinet cogwheel controller cornet crank dinghy dynamo ' +
  'eraser fan flashlight flipper funnel gearbox gem glowstick gramophone handlebar headset hovercraft jetpack ' +
  'jukebox kaleidoscope keyboard ladle lamp lens locket lollipop mallet map marimba microphone mirror monorail ' +
  'motor necklace notebook oboe orb organ ornament pail parachute pedal pencil pinata pixel plunger pocketwatch ' +
  'pompom prism propeller quill raincoat recorder ribbon ring rollerskate rowboat saddle saxophone scarf scroll ' +
  'shaker shell sitar skateboard slide snorkel snowglobe spade spindle sprinkler stilts stool streamer sundial').split(' ');

const unique = (list, n) => [...new Set(list)].filter(w => /^[a-z]{2,12}$/.test(w)).slice(0, n);
const PLACE = unique(PLACES, 256);
const THING = unique(THINGS, 256);

export function newMacName() {
  return `${PLACE[randomInt(PLACE.length)]}-${THING[randomInt(THING.length)]}-${randomInt(1000, 10000)}`;
}

// Suggested backup passwords: five random words, about 50 bits from these lists alone.
export function suggestPassword() {
  const pick = () => (randomInt(2) ? PLACE : THING)[randomInt(256)];
  return Array.from({ length: 5 }, pick).join('-');
}

export const wordCounts = () => ({ places: PLACE.length, things: THING.length });
