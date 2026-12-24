// Server-side questionnaire catalog (p418).
// Generated from the canonical catalog by p418_generate.py; edit the
// catalog, not the template tables. Ids, labels, types, and required
// flags match the app; service-question options stay stripped here, as
// before, because validation is presence-only and answers are stored
// verbatim. Exact registry-name lookup for new jobs, frozen legacy
// templates so an exactly-old payload still posts.

import { CATEGORY_ALIASES, categoryAliasFor, normalizeCategoryKey } from './serviceCategories'

export type QType = 'text' | 'textarea' | 'select' | 'multiselect' | 'yesno' | 'number'

export interface QField {
  id: string
  label: string
  type: QType
  required?: boolean
  options?: string[]
}

interface Questionnaire {
  serviceMatch: string[]
  fields: QField[]
}

const COMMON_END: QField[] = [
  {
    id: 'urgency',
    label: 'How soon do you need this done?',
    type: 'select',
    required: true,
    options: ['ASAP / emergency', 'Within a week', 'Within a month', 'Flexible'],
  },
  {
    id: 'budget_band',
    label: "What's your estimated budget?",
    type: 'select',
    required: true,
    options: ['Under $250', '$250–$500', '$500–$1,500', '$1,500–$5,000', '$5,000+', 'Not sure yet'],
  },
  {
    id: 'notes',
    label: 'Anything else the pro should know?',
    type: 'textarea',
    required: false,
  },
]

// p418: 104 service templates, exactly 2 required questions each.
// Only snow (Snow plow / Snow removal) and home_move (Local Moving /
// Residential Moving) are shared; everything else is service-specific.
const QUESTIONNAIRE_TEMPLATES: Record<string, QField[]> = {
  roofing: [
    { id: 'issue', label: 'What is the main roof issue?', type: 'select', required: true },
    { id: 'stories', label: 'How many stories is the home?', type: 'select', required: true },
    ...COMMON_END,
  ],
  window_replacement: [
    { id: 'work', label: 'What do you need for windows?', type: 'select', required: true },
    { id: 'count', label: 'How many windows?', type: 'select', required: true },
    ...COMMON_END,
  ],
  door_installation: [
    { id: 'work', label: 'What door work do you need?', type: 'select', required: true },
    { id: 'count', label: 'How many doors?', type: 'select', required: true },
    ...COMMON_END,
  ],
  chimney: [
    { id: 'issue', label: 'What is the main chimney concern?', type: 'select', required: true },
    { id: 'urgent', label: 'Is this an urgent or safety concern?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  flooring: [
    { id: 'work', label: 'What flooring work do you need?', type: 'select', required: true },
    { id: 'size', label: 'Rough size of the area?', type: 'select', required: true },
    ...COMMON_END,
  ],
  electrical: [
    { id: 'issue', label: 'What electrical work do you need?', type: 'select', required: true },
    { id: 'scope', label: 'Is this a repair or a new install?', type: 'select', required: true },
    ...COMMON_END,
  ],
  plumbing: [
    { id: 'issue', label: 'What is the main plumbing issue?', type: 'select', required: true },
    { id: 'where', label: 'Where is the problem?', type: 'select', required: true },
    ...COMMON_END,
  ],
  hvac: [
    { id: 'system', label: 'What system is it?', type: 'select', required: true },
    { id: 'issue', label: 'What is happening?', type: 'select', required: true },
    ...COMMON_END,
  ],
  handyman: [
    { id: 'task_type', label: 'What kind of help?', type: 'select', required: true },
    { id: 'count', label: 'How many tasks roughly?', type: 'select', required: true },
    ...COMMON_END,
  ],
  pool: [
    { id: 'work', label: 'What do you need?', type: 'select', required: true },
    { id: 'type', label: 'Pool / spa type', type: 'select', required: true },
    ...COMMON_END,
  ],
  snow: [
    { id: 'area', label: 'What needs clearing?', type: 'select', required: true },
    { id: 'frequency', label: 'One storm or seasonal?', type: 'select', required: true },
    ...COMMON_END,
  ],
  general_contracting: [
    { id: 'project', label: 'What kind of remodel?', type: 'select', required: true },
    { id: 'stage', label: 'Where are you in the process?', type: 'select', required: true },
    ...COMMON_END,
  ],
  foundation: [
    { id: 'issue', label: 'What is the main foundation concern?', type: 'select', required: true },
    { id: 'urgent', label: 'Is this an urgent or safety concern?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  pest: [
    { id: 'pest', label: 'What are you dealing with?', type: 'select', required: true },
    { id: 'where', label: 'Where have you seen activity?', type: 'select', required: true },
    ...COMMON_END,
  ],
  solar: [
    { id: 'goal', label: 'What are you looking for?', type: 'select', required: true },
    { id: 'roof_owner', label: 'Do you own the home?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  garage_door: [
    { id: 'work', label: 'What do you need for the garage door?', type: 'select', required: true },
    { id: 'opener', label: 'Is an automatic opener involved?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  locksmith: [
    { id: 'work', label: 'What lock / security help?', type: 'select', required: true },
    { id: 'urgent_lock', label: 'Are you locked out right now?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  house_cleaning: [
    { id: 'type', label: 'What kind of cleaning?', type: 'select', required: true },
    { id: 'size', label: 'Home size', type: 'select', required: true },
    ...COMMON_END,
  ],
  driveway_paving: [
    { id: 'driveway_paving_work', label: 'What do you need for the driveway?', type: 'select', required: true },
    { id: 'driveway_paving_size', label: 'About how big is the driveway?', type: 'select', required: true },
    ...COMMON_END,
  ],
  masonry: [
    { id: 'what', label: 'What needs brick or stone work?', type: 'select', required: true },
    { id: 'masonry_work', label: 'Repair what is there, or build new?', type: 'select', required: true },
    ...COMMON_END,
  ],
  fence: [
    { id: 'fence_work', label: 'What do you need for the fence?', type: 'select', required: true },
    { id: 'fence_size', label: 'About how long is the fence?', type: 'select', required: true },
    ...COMMON_END,
  ],
  deck_building: [
    { id: 'deck_building_work', label: 'What do you need for the deck?', type: 'select', required: true },
    { id: 'deck_building_size', label: 'About how big is the deck?', type: 'select', required: true },
    ...COMMON_END,
  ],
  siding: [
    { id: 'siding_work', label: 'What do you need for the siding?', type: 'select', required: true },
    { id: 'siding_size', label: 'How much of the home?', type: 'select', required: true },
    ...COMMON_END,
  ],
  gutters: [
    { id: 'gutters_work', label: 'What do you need for the gutters?', type: 'select', required: true },
    { id: 'stories', label: 'How many stories is the home?', type: 'select', required: true },
    ...COMMON_END,
  ],
  exterior_painting: [
    { id: 'exterior_painting_scope', label: 'What needs painting outside?', type: 'select', required: true },
    { id: 'stories', label: 'How many stories is the home?', type: 'select', required: true },
    ...COMMON_END,
  ],
  pressure_washing: [
    { id: 'what', label: 'What needs washing?', type: 'select', required: true },
    { id: 'pressure_washing_size', label: 'How much is there to wash?', type: 'select', required: true },
    ...COMMON_END,
  ],
  concrete_patios: [
    { id: 'what', label: 'What concrete work do you need?', type: 'select', required: true },
    { id: 'concrete_patios_work', label: 'New, repair, or replace?', type: 'select', required: true },
    ...COMMON_END,
  ],
  retaining_walls: [
    { id: 'work', label: 'What do you need for the wall?', type: 'select', required: true },
    { id: 'size', label: 'About how long is the wall?', type: 'select', required: true },
    ...COMMON_END,
  ],
  driveway_sealcoating: [
    { id: 'driveway_sealcoating_size', label: 'About how big is the driveway?', type: 'select', required: true },
    { id: 'cracks', label: 'Do cracks need fixing too?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  deck_staining: [
    { id: 'deck_staining_work', label: 'What does the deck need?', type: 'select', required: true },
    { id: 'deck_staining_size', label: 'About how big is the deck?', type: 'select', required: true },
    ...COMMON_END,
  ],
  outdoor_lighting: [
    { id: 'what', label: 'What outdoor lights do you need?', type: 'select', required: true },
    { id: 'count', label: 'How many lights?', type: 'select', required: true },
    ...COMMON_END,
  ],
  sheds: [
    { id: 'work', label: 'What do you need for the shed?', type: 'select', required: true },
    { id: 'size', label: 'About how big is the shed?', type: 'select', required: true },
    ...COMMON_END,
  ],
  home_additions: [
    { id: 'project', label: 'What do you want to add?', type: 'select', required: true },
    { id: 'stage', label: 'Where are you in the process?', type: 'select', required: true },
    ...COMMON_END,
  ],
  waterproofing: [
    { id: 'where', label: 'Where is the water getting in?', type: 'select', required: true },
    { id: 'waterproofing_issue', label: 'What is happening?', type: 'select', required: true },
    ...COMMON_END,
  ],
  bathroom_remodel: [
    { id: 'bathroom_remodel_project', label: 'What do you want done in the bathroom?', type: 'select', required: true },
    { id: 'bathroom_remodel_stage', label: 'Where are you in the process?', type: 'select', required: true },
    ...COMMON_END,
  ],
  kitchen_remodel: [
    { id: 'kitchen_remodel_project', label: 'What do you want done in the kitchen?', type: 'select', required: true },
    { id: 'kitchen_remodel_stage', label: 'Where are you in the process?', type: 'select', required: true },
    ...COMMON_END,
  ],
  basement_finishing: [
    { id: 'basement_finishing_project', label: 'What do you want in the basement?', type: 'select', required: true },
    { id: 'basement_finishing_stage', label: 'Where are you in the process?', type: 'select', required: true },
    ...COMMON_END,
  ],
  interior_painting: [
    { id: 'interior_painting_scope', label: 'What needs painting inside?', type: 'select', required: true },
    { id: 'interior_painting_size', label: 'Rough size of the job?', type: 'select', required: true },
    ...COMMON_END,
  ],
  lighting_installation: [
    { id: 'what', label: 'What lights do you need?', type: 'select', required: true },
    { id: 'count', label: 'How many lights?', type: 'select', required: true },
    ...COMMON_END,
  ],
  drywall: [
    { id: 'work', label: 'What drywall work do you need?', type: 'select', required: true },
    { id: 'size', label: 'How big is the area?', type: 'select', required: true },
    ...COMMON_END,
  ],
  furniture_assembly: [
    { id: 'what', label: 'What needs putting together?', type: 'select', required: true },
    { id: 'furniture_assembly_count', label: 'How many pieces?', type: 'select', required: true },
    ...COMMON_END,
  ],
  tv_mounting: [
    { id: 'count', label: 'How many TVs?', type: 'select', required: true },
    { id: 'wall', label: 'What kind of wall will it go on?', type: 'select', required: true },
    ...COMMON_END,
  ],
  countertops: [
    { id: 'where', label: 'Where is the countertop?', type: 'select', required: true },
    { id: 'material', label: 'What kind of countertop?', type: 'select', required: true },
    ...COMMON_END,
  ],
  cabinets: [
    { id: 'where', label: 'Where are the cabinets?', type: 'select', required: true },
    { id: 'work', label: 'New cabinets, or fix what you have?', type: 'select', required: true },
    ...COMMON_END,
  ],
  tile: [
    { id: 'where', label: 'Where does the tile go?', type: 'select', required: true },
    { id: 'size', label: 'How big is the area?', type: 'select', required: true },
    ...COMMON_END,
  ],
  home_automation: [
    { id: 'what', label: 'What do you want set up?', type: 'select', required: true },
    { id: 'work', label: 'New setup, or fix what you have?', type: 'select', required: true },
    ...COMMON_END,
  ],
  home_security: [
    { id: 'what', label: 'What do you need?', type: 'select', required: true },
    { id: 'work', label: 'New setup, or fix what you have?', type: 'select', required: true },
    ...COMMON_END,
  ],
  generator: [
    { id: 'work', label: 'What do you need for the generator?', type: 'select', required: true },
    { id: 'type', label: 'What kind of generator?', type: 'select', required: true },
    ...COMMON_END,
  ],
  insulation: [
    { id: 'where', label: 'Where does the insulation go?', type: 'select', required: true },
    { id: 'work', label: 'Add new, or replace old?', type: 'select', required: true },
    ...COMMON_END,
  ],
  hardwood_refinishing: [
    { id: 'size', label: 'How much floor is there?', type: 'select', required: true },
    { id: 'condition', label: 'What shape are the floors in?', type: 'select', required: true },
    ...COMMON_END,
  ],
  carpet_installation: [
    { id: 'size', label: 'How many rooms?', type: 'select', required: true },
    { id: 'material', label: 'Do you have the carpet already?', type: 'select', required: true },
    ...COMMON_END,
  ],
  blinds_shades: [
    { id: 'count', label: 'How many windows?', type: 'select', required: true },
    { id: 'material', label: 'Do you have the blinds already?', type: 'select', required: true },
    ...COMMON_END,
  ],
  closet_organization: [
    { id: 'what', label: 'What space needs organizing?', type: 'select', required: true },
    { id: 'work', label: 'Shelves built in, or just organizing?', type: 'select', required: true },
    ...COMMON_END,
  ],
  glass_shower_doors: [
    { id: 'what', label: 'What glass work do you need?', type: 'select', required: true },
    { id: 'work', label: 'New, replace, or repair?', type: 'select', required: true },
    ...COMMON_END,
  ],
  interior_design: [
    { id: 'work', label: 'What help do you want?', type: 'select', required: true },
    { id: 'size', label: 'How many rooms?', type: 'select', required: true },
    ...COMMON_END,
  ],
  appliance_repair: [
    { id: 'what', label: 'What appliance is it?', type: 'select', required: true },
    { id: 'issue', label: 'What is happening?', type: 'select', required: true },
    ...COMMON_END,
  ],
  water_heater: [
    { id: 'issue', label: 'What is happening?', type: 'select', required: true },
    { id: 'type', label: 'What kind of water heater?', type: 'select', required: true },
    ...COMMON_END,
  ],
  drain_cleaning: [
    { id: 'where', label: 'Which drain is clogged?', type: 'select', required: true },
    { id: 'issue', label: 'How bad is it?', type: 'select', required: true },
    ...COMMON_END,
  ],
  ev_charger: [
    { id: 'material', label: 'Do you have the charger already?', type: 'select', required: true },
    { id: 'where', label: 'Where will the charger go?', type: 'select', required: true },
    ...COMMON_END,
  ],
  sump_pump: [
    { id: 'work', label: 'What do you need for the sump pump?', type: 'select', required: true },
    { id: 'water_now', label: 'Is there water in the basement now?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  water_filtration: [
    { id: 'what', label: 'What do you want?', type: 'select', required: true },
    { id: 'source', label: 'City water or well water?', type: 'select', required: true },
    ...COMMON_END,
  ],
  crawl_space: [
    { id: 'crawl_space_work', label: 'What does the crawl space need?', type: 'select', required: true },
    { id: 'size', label: 'How big is it?', type: 'select', required: true },
    ...COMMON_END,
  ],
  landscaping: [
    { id: 'landscaping_work', label: 'What do you need?', type: 'select', required: true },
    { id: 'landscaping_lot', label: 'Rough lot / yard size?', type: 'select', required: true },
    ...COMMON_END,
  ],
  tree: [
    { id: 'tree_work', label: 'What do you need for the tree?', type: 'select', required: true },
    { id: 'count', label: 'How many trees?', type: 'select', required: true },
    ...COMMON_END,
  ],
  lawn_mowing: [
    { id: 'frequency', label: 'How often?', type: 'select', required: true },
    { id: 'lawn_mowing_lot', label: 'Rough lot / yard size?', type: 'select', required: true },
    ...COMMON_END,
  ],
  leaf_removal: [
    { id: 'lot', label: 'Rough lot / yard size?', type: 'select', required: true },
    { id: 'work', label: 'What should happen to the leaves?', type: 'select', required: true },
    ...COMMON_END,
  ],
  stump_grinding: [
    { id: 'count', label: 'How many stumps?', type: 'select', required: true },
    { id: 'size', label: 'About how wide is the stump?', type: 'select', required: true },
    ...COMMON_END,
  ],
  sprinkler: [
    { id: 'work', label: 'What do you need?', type: 'select', required: true },
    { id: 'lot', label: 'Rough lot / yard size?', type: 'select', required: true },
    ...COMMON_END,
  ],
  junk_removal: [
    { id: 'what', label: 'What needs to go?', type: 'select', required: true },
    { id: 'junk_removal_volume', label: 'About how much?', type: 'select', required: true },
    ...COMMON_END,
  ],
  estate_cleanout: [
    { id: 'size', label: 'How much needs clearing?', type: 'select', required: true },
    { id: 'work', label: 'What should happen to the things?', type: 'select', required: true },
    ...COMMON_END,
  ],
  property_management: [
    { id: 'work', label: 'What help do you need?', type: 'select', required: true },
    { id: 'count', label: 'How many homes or units?', type: 'select', required: true },
    ...COMMON_END,
  ],
  septic: [
    { id: 'work', label: 'What do you need?', type: 'select', required: true },
    { id: 'urgent', label: 'Is it backing up right now?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  well: [
    { id: 'issue', label: 'What is happening?', type: 'select', required: true },
    { id: 'water_now', label: 'Do you have water right now?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  demolition: [
    { id: 'what', label: 'What needs to come down?', type: 'select', required: true },
    { id: 'debris', label: 'Should they haul the debris away too?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  excavation: [
    { id: 'what', label: 'What is the digging for?', type: 'select', required: true },
    { id: 'size', label: 'How big is the job?', type: 'select', required: true },
    ...COMMON_END,
  ],
  oil_tank: [
    { id: 'where', label: 'Where is the tank?', type: 'select', required: true },
    { id: 'empty', label: 'Is the tank empty?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  commercial_cleaning: [
    { id: 'commercial_cleaning_type', label: 'What kind of place is it?', type: 'select', required: true },
    { id: 'frequency', label: 'How often?', type: 'select', required: true },
    ...COMMON_END,
  ],
  carpet_cleaning: [
    { id: 'carpet_cleaning_size', label: 'How many rooms?', type: 'select', required: true },
    { id: 'issue', label: 'Anything tough in the carpet?', type: 'select', required: true },
    ...COMMON_END,
  ],
  window_cleaning: [
    { id: 'scope', label: 'Inside, outside, or both?', type: 'select', required: true },
    { id: 'stories', label: 'How many stories is the home?', type: 'select', required: true },
    ...COMMON_END,
  ],
  duct_cleaning: [
    { id: 'duct_cleaning_size', label: 'Home size', type: 'select', required: true },
    { id: 'issue', label: 'Why do the ducts need cleaning?', type: 'select', required: true },
    ...COMMON_END,
  ],
  dryer_vent: [
    { id: 'work', label: 'What do you need?', type: 'select', required: true },
    { id: 'where', label: 'Where is the dryer?', type: 'select', required: true },
    ...COMMON_END,
  ],
  post_construction_cleaning: [
    { id: 'post_construction_cleaning_size', label: 'How big is the space?', type: 'select', required: true },
    { id: 'work', label: 'What needs cleaning?', type: 'select', required: true },
    ...COMMON_END,
  ],
  water_damage: [
    { id: 'issue', label: 'What happened?', type: 'select', required: true },
    { id: 'water_now', label: 'Is it still wet right now?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  fire_damage: [
    { id: 'issue', label: 'What kind of damage?', type: 'select', required: true },
    { id: 'size', label: 'How much of the home?', type: 'select', required: true },
    ...COMMON_END,
  ],
  mold: [
    { id: 'where', label: 'Where is the mold?', type: 'select', required: true },
    { id: 'size', label: 'How much mold is there?', type: 'select', required: true },
    ...COMMON_END,
  ],
  home_move: [
    { id: 'size', label: 'How big is the move?', type: 'select', required: true },
    { id: 'stairs', label: 'Are there stairs or an elevator?', type: 'select', required: true },
    ...COMMON_END,
  ],
  long_distance_move: [
    { id: 'size', label: 'How big is the move?', type: 'select', required: true },
    { id: 'distance', label: 'How far is the move?', type: 'select', required: true },
    ...COMMON_END,
  ],
  international_move: [
    { id: 'size', label: 'How big is the move?', type: 'select', required: true },
    { id: 'packing', label: 'Do you need packing help too?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  international_shipping: [
    { id: 'what', label: 'What are you shipping?', type: 'select', required: true },
    { id: 'volume', label: 'About how much?', type: 'select', required: true },
    ...COMMON_END,
  ],
  furniture_shipping: [
    { id: 'what', label: 'What needs shipping?', type: 'select', required: true },
    { id: 'distance', label: 'How far is it going?', type: 'select', required: true },
    ...COMMON_END,
  ],
  packing: [
    { id: 'work', label: 'Packing, unpacking, or both?', type: 'select', required: true },
    { id: 'size', label: 'Home size', type: 'select', required: true },
    ...COMMON_END,
  ],
  loading: [
    { id: 'work', label: 'Loading, unloading, or both?', type: 'select', required: true },
    { id: 'volume', label: 'About how much?', type: 'select', required: true },
    ...COMMON_END,
  ],
  storage: [
    { id: 'what', label: 'What needs storing?', type: 'select', required: true },
    { id: 'duration', label: 'For how long?', type: 'select', required: true },
    ...COMMON_END,
  ],
  commercial_move: [
    { id: 'size', label: 'How big is the office or business?', type: 'select', required: true },
    { id: 'stairs', label: 'Are there stairs or an elevator?', type: 'select', required: true },
    ...COMMON_END,
  ],
  moving_hauling: [
    { id: 'moving_hauling_type', label: 'Job type', type: 'select', required: true },
    { id: 'moving_hauling_volume', label: 'About how much?', type: 'select', required: true },
    ...COMMON_END,
  ],
  home_inspection: [
    { id: 'reason', label: 'Why do you need the inspection?', type: 'select', required: true },
    { id: 'size', label: 'Home size', type: 'select', required: true },
    ...COMMON_END,
  ],
  radon: [
    { id: 'reason', label: 'Why do you need the test?', type: 'select', required: true },
    { id: 'basement', label: 'Does the home have a basement?', type: 'yesno', required: true },
    ...COMMON_END,
  ],
  energy_audit: [
    { id: 'issue', label: 'What is the main worry?', type: 'select', required: true },
    { id: 'size', label: 'Home size', type: 'select', required: true },
    ...COMMON_END,
  ],
  appraisal: [
    { id: 'reason', label: 'Why do you need the appraisal?', type: 'select', required: true },
    { id: 'type', label: 'What kind of property?', type: 'select', required: true },
    ...COMMON_END,
  ],
  structural_engineering: [
    { id: 'issue', label: 'What is the concern?', type: 'select', required: true },
    { id: 'type', label: 'What kind of building?', type: 'select', required: true },
    ...COMMON_END,
  ],
  architectural: [
    { id: 'project', label: 'What do you need plans for?', type: 'select', required: true },
    { id: 'stage', label: 'Where are you in the process?', type: 'select', required: true },
    ...COMMON_END,
  ],
  land_surveying: [
    { id: 'reason', label: 'Why do you need the survey?', type: 'select', required: true },
    { id: 'lot', label: 'Rough lot / yard size?', type: 'select', required: true },
    ...COMMON_END,
  ],
  real_estate_photo: [
    { id: 'work', label: 'What do you need?', type: 'select', required: true },
    { id: 'size', label: 'Home size', type: 'select', required: true },
    ...COMMON_END,
  ],
  home_staging: [
    { id: 'size', label: 'How many rooms?', type: 'select', required: true },
    { id: 'occupied', label: 'Is the home empty or lived in?', type: 'select', required: true },
    ...COMMON_END,
  ],
}

// The exact 106 registry names. No substring matching for new jobs:
// Waterproofing must never get roof questions again, and Crawl space
// work must never get pool questions again.
const SERVICE_TO_TEMPLATE: Record<string, string> = {
  Roofing: 'roofing',
  'Driveway paving': 'driveway_paving',
  Masonry: 'masonry',
  'Fence installation': 'fence',
  'Deck building': 'deck_building',
  'Window replacement': 'window_replacement',
  'Door installation': 'door_installation',
  Siding: 'siding',
  'Gutters & downspouts': 'gutters',
  'Exterior painting': 'exterior_painting',
  'Pressure washing': 'pressure_washing',
  'Chimney service': 'chimney',
  'Bathroom remodel': 'bathroom_remodel',
  'Kitchen remodel': 'kitchen_remodel',
  'Basement finishing': 'basement_finishing',
  'Interior painting': 'interior_painting',
  Flooring: 'flooring',
  Electrical: 'electrical',
  Plumbing: 'plumbing',
  'HVAC / AC': 'hvac',
  'Lighting installation': 'lighting_installation',
  'Home security': 'home_security',
  Locksmith: 'locksmith',
  'Snow plow': 'snow',
  'Drywall & plastering': 'drywall',
  'Furniture assembly': 'furniture_assembly',
  'General handyman': 'handyman',
  Landscaping: 'landscaping',
  'Tree removal / trimming': 'tree',
  'Pool service': 'pool',
  'Junk removal': 'junk_removal',
  'Snow removal': 'snow',
  'General contracting': 'general_contracting',
  'Foundation repair': 'foundation',
  'Moving & hauling': 'moving_hauling',
  'Local Moving': 'home_move',
  'Long-Distance Moving': 'long_distance_move',
  'International Moving': 'international_move',
  'International Shipping': 'international_shipping',
  'Furniture & Appliance Shipping': 'furniture_shipping',
  'Packing & Unpacking': 'packing',
  'Loading & Unloading': 'loading',
  'Storage Services': 'storage',
  'Residential Moving': 'home_move',
  'Commercial & Office Moving': 'commercial_move',
  'Property management': 'property_management',
  'Pest control': 'pest',
  'Solar panel installation': 'solar',
  'Garage door repair': 'garage_door',
  'House cleaning': 'house_cleaning',
  'Commercial cleaning': 'commercial_cleaning',
  'Appliance repair': 'appliance_repair',
  'Carpet cleaning': 'carpet_cleaning',
  'Water damage restoration': 'water_damage',
  'Fire damage restoration': 'fire_damage',
  'Mold remediation': 'mold',
  Insulation: 'insulation',
  'Countertop installation': 'countertops',
  'Cabinet installation': 'cabinets',
  'Tile installation': 'tile',
  'Home automation': 'home_automation',
  'Interior design': 'interior_design',
  'Window cleaning': 'window_cleaning',
  Waterproofing: 'waterproofing',
  'Generator installation': 'generator',
  'Home inspection': 'home_inspection',
  'Septic services': 'septic',
  'Well services': 'well',
  Demolition: 'demolition',
  Excavation: 'excavation',
  'Architectural services': 'architectural',
  'Land surveying': 'land_surveying',
  'Home photography & videography': 'real_estate_photo',
  'Home staging': 'home_staging',
  'Duct cleaning': 'duct_cleaning',
  'Water heater installation & repair': 'water_heater',
  'Drain cleaning': 'drain_cleaning',
  'EV charger installation': 'ev_charger',
  'TV mounting': 'tv_mounting',
  'Hardwood refinishing': 'hardwood_refinishing',
  'Concrete & patios': 'concrete_patios',
  'Lawn mowing': 'lawn_mowing',
  'Sprinkler & irrigation': 'sprinkler',
  'Estate cleanout': 'estate_cleanout',
  'Dryer vent cleaning': 'dryer_vent',
  'Carpet installation': 'carpet_installation',
  'Blinds & shades': 'blinds_shades',
  'Closet organization': 'closet_organization',
  'Glass & shower doors': 'glass_shower_doors',
  'Leaf removal': 'leaf_removal',
  'Retaining walls': 'retaining_walls',
  'Driveway sealcoating': 'driveway_sealcoating',
  'Stump grinding': 'stump_grinding',
  'Deck staining': 'deck_staining',
  'Outdoor lighting': 'outdoor_lighting',
  Sheds: 'sheds',
  'Home additions': 'home_additions',
  'Radon testing': 'radon',
  'Energy audit': 'energy_audit',
  Appraisal: 'appraisal',
  'Structural engineering': 'structural_engineering',
  'Post-construction cleaning': 'post_construction_cleaning',
  'Oil tank removal': 'oil_tank',
  'Sump pump': 'sump_pump',
  'Water filtration': 'water_filtration',
  'Crawl space work': 'crawl_space',
}

/** Generic questions for a custom or unknown service only. Every
 *  registry service has its own template above.
 */
const FALLBACK: QField[] = [
  { id: 'job_type', label: 'What best describes the job?', type: 'select', required: true },
  { id: 'location_on_property', label: 'Where is the work?', type: 'select', required: true },
  ...COMMON_END,
]

// Frozen pre-p418 templates, in the old substring routing order, ONLY
// so answers stored before p418 keep their exact old labels (and the
// worker can still accept an exactly-old payload). Old ids repeat
// across templates with different labels, so old answers are always
// looked up through the job's own service, never by id alone. Never
// use these to ask a new job anything.
const LEGACY_QUESTIONNAIRES: Questionnaire[] = [
  {
    serviceMatch: ['plumb'],
    fields: [
      { id: 'issue', label: 'What is the main plumbing issue?', type: 'select', required: true },
      { id: 'where', label: 'Where is the problem?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['electr', 'lighting'],
    fields: [
      { id: 'issue', label: 'What electrical work do you need?', type: 'select', required: true },
      { id: 'scope', label: 'Is this a repair or a new install?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['hvac', 'furnace', 'air condition', 'ac repair', 'thermostat'],
    fields: [
      { id: 'system', label: 'What system is it?', type: 'select', required: true },
      { id: 'issue', label: 'What is happening?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['paint'],
    fields: [
      { id: 'scope', label: 'Interior, exterior, or cabinets?', type: 'select', required: true },
      { id: 'size', label: 'Rough size of the job?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['roof'],
    fields: [
      { id: 'issue', label: 'What is the main roof issue?', type: 'select', required: true },
      { id: 'stories', label: 'How many stories is the home?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['house cleaning', 'carpet cleaning', 'cleaning', 'maid'],
    fields: [
      { id: 'type', label: 'What kind of cleaning?', type: 'select', required: true },
      { id: 'size', label: 'Home size', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['snow'],
    fields: [
      { id: 'area', label: 'What needs clearing?', type: 'select', required: true },
      { id: 'frequency', label: 'One storm or seasonal?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['landscap', 'lawn', 'tree'],
    fields: [
      { id: 'work', label: 'What do you need?', type: 'select', required: true },
      { id: 'lot', label: 'Rough lot / yard size?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['moving', 'junk', 'haul'],
    fields: [
      { id: 'type', label: 'Job type', type: 'select', required: true },
      { id: 'volume', label: 'About how much?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['garage door'],
    fields: [
      { id: 'work', label: 'What do you need for the garage door?', type: 'select', required: true },
      { id: 'opener', label: 'Is an automatic opener involved?', type: 'yesno', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['door installation', 'door install', 'entry door', 'exterior door'],
    fields: [
      { id: 'work', label: 'What door work do you need?', type: 'select', required: true },
      { id: 'count', label: 'How many doors?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['handyman', 'drywall', 'furniture'],
    fields: [
      { id: 'task_type', label: 'What kind of help?', type: 'select', required: true },
      { id: 'count', label: 'How many tasks roughly?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['window'],
    fields: [
      { id: 'work', label: 'What do you need for windows?', type: 'select', required: true },
      { id: 'count', label: 'How many windows?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['floor'],
    fields: [
      { id: 'work', label: 'What flooring work do you need?', type: 'select', required: true },
      { id: 'size', label: 'Rough size of the area?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['kitchen', 'bathroom', 'basement finish', 'remodel', 'general contracting'],
    fields: [
      { id: 'project', label: 'What kind of remodel?', type: 'select', required: true },
      { id: 'stage', label: 'Where are you in the process?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['chimney'],
    fields: [
      { id: 'issue', label: 'What is the main chimney concern?', type: 'select', required: true },
      { id: 'urgent', label: 'Is this an urgent or safety concern?', type: 'yesno', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['foundation'],
    fields: [
      { id: 'issue', label: 'What is the main foundation concern?', type: 'select', required: true },
      { id: 'urgent', label: 'Is this an urgent or safety concern?', type: 'yesno', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['concrete', 'masonry', 'siding', 'gutter', 'pressure', 'driveway', 'paving', 'fence', 'deck'],
    fields: [
      { id: 'work', label: 'What work do you need?', type: 'select', required: true },
      { id: 'size', label: 'Rough size of the area?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['pest', 'wildlife'],
    fields: [
      { id: 'pest', label: 'What are you dealing with?', type: 'select', required: true },
      { id: 'where', label: 'Where have you seen activity?', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['pool', 'hot tub', 'spa'],
    fields: [
      { id: 'work', label: 'What do you need?', type: 'select', required: true },
      { id: 'type', label: 'Pool / spa type', type: 'select', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['lock'],
    fields: [
      { id: 'work', label: 'What lock / security help?', type: 'select', required: true },
      { id: 'urgent_lock', label: 'Are you locked out right now?', type: 'yesno', required: true },
      ...COMMON_END,
    ],
  },
  {
    serviceMatch: ['solar'],
    fields: [
      { id: 'goal', label: 'What are you looking for?', type: 'select', required: true },
      { id: 'roof_owner', label: 'Do you own the home?', type: 'yesno', required: true },
      ...COMMON_END,
    ],
  },
]

const LEGACY_FALLBACK: QField[] = [
  { id: 'job_type', label: 'What best describes the job?', type: 'select', required: true },
  { id: 'location_on_property', label: 'Where is the work?', type: 'select', required: true },
  ...COMMON_END,
]

const categoryKey = normalizeCategoryKey

const TEMPLATE_BY_SERVICE_KEY = new Map(
  Object.entries(SERVICE_TO_TEMPLATE).map(([name, tpl]) => [categoryKey(name), tpl] as const),
)

// p419: Gabriel renamed Real estate photography & videography to
// Home photography & videography (same service). The catalog carries
// the new name; the old name stays a working alias for old jobs and
// older clients, whichever side of the migration they are on.
const QUESTIONNAIRE_NAME_ALIASES: Record<string, string> = {
  'home photography & videography': 'Real estate photography & videography',
  'real estate photography & videography': 'Home photography & videography',
}

/** Questions for a new job: the exact registry service, else a known
 *  alias of one, else the generic pair for a custom service.
 */
const QUESTIONNAIRE_ALIASES_BY_KEY = new Map(
  Object.entries(QUESTIONNAIRE_NAME_ALIASES).map(([k, v]) => [normalizeCategoryKey(k), v] as const),
)

export function questionnaireForService(service: string): QField[] {
  const k = categoryKey(service || '')
  const direct = TEMPLATE_BY_SERVICE_KEY.get(k)
  if (direct) return QUESTIONNAIRE_TEMPLATES[direct]
  const alias = QUESTIONNAIRE_ALIASES_BY_KEY.get(k) || categoryAliasFor(k)
  const viaAlias = alias ? TEMPLATE_BY_SERVICE_KEY.get(categoryKey(alias)) : undefined
  return viaAlias ? QUESTIONNAIRE_TEMPLATES[viaAlias] : FALLBACK
}

/** The exact template a job posted before p418 was asked: the old
 *  lowercase substring routing on the raw category, first match wins.
 */
function legacyQuestionnaireForService(service: string): QField[] {
  const s = String(service || '').toLowerCase()
  for (const q of LEGACY_QUESTIONNAIRES) {
    if (q.serviceMatch.some((m) => s.includes(m))) return q.fields
  }
  return LEGACY_FALLBACK
}

export function isMissingAnswer(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)
}

const SHARED_FIELD_IDS = new Set(COMMON_END.map((f) => f.id))

function shownAnswer(value: unknown): string {
  if (isMissingAnswer(value)) return ''
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (Array.isArray(value)) return value.map(String).filter(Boolean).join(', ')
  return String(value).trim()
}

export interface QuestionnaireAnswerRow {
  id: string
  label: string
  value: string
}

/** Stored answers with the labels of the questions that were actually
 *  asked. A new service-question id present means the new questions;
 *  else a legacy one present means the frozen old template for this
 *  category; else the new questions. Field order, empty answers
 *  skipped, yes/no shown as Yes/No, and any other stored key appended
 *  with a plain-words label instead of being dropped.
 */
export function questionnaireAnswerRows(
  category: string,
  answers: Record<string, unknown>,
): QuestionnaireAnswerRow[] {
  const stored = answers && typeof answers === 'object' ? answers : {}
  const current = questionnaireForService(category || '')
  const legacy = legacyQuestionnaireForService(category || '')
  const hasServiceAnswer = (fields: QField[]) =>
    fields.some((f) => !SHARED_FIELD_IDS.has(f.id) && shownAnswer(stored[f.id]) !== '')
  const fields = hasServiceAnswer(current) || !hasServiceAnswer(legacy) ? current : legacy
  const rows: QuestionnaireAnswerRow[] = []
  const known = new Set<string>()
  for (const field of fields) {
    known.add(field.id)
    const value = shownAnswer(stored[field.id])
    if (value) rows.push({ id: field.id, label: field.label, value })
  }
  for (const [id, raw] of Object.entries(stored)) {
    if (known.has(id)) continue
    const value = shownAnswer(raw)
    if (!value) continue
    const words = id.replace(/[_-]+/g, ' ').trim()
    rows.push({ id, label: words ? words.charAt(0).toUpperCase() + words.slice(1) : id, value })
  }
  return rows
}

function firstMissingRequired(fields: QField[], answers: Record<string, unknown>): QField | null {
  for (const f of fields) {
    if (!f.required) continue
    const v = answers[f.id]
    if (v === undefined || v === null || v === '') return f
    if (Array.isArray(v) && !v.length) return f
  }
  return null
}

/** Link flow (Gabriel, Dec 24, 2026): a project creation that arrived
 *  through a Benny lead-hunter link (the site sends link_flow) validates
 *  against a relaxed required set — the service questions and "How soon"
 *  may be skipped, but "What's your estimated budget?" (budget_band)
 *  stays required, as do title / service / ZIP (enforced by the route).
 *  Every other creation — the app, regular site users, invited-pro
 *  postings — validates exactly as before. The flag is a flow marker,
 *  not a security boundary: the worst a hand-crafted request can do is
 *  skip the same questions a link visitor may skip.
 */
export const LINK_FLOW_REQUIRED_FIELD_IDS: ReadonlySet<string> = new Set(['budget_band'])

function linkFlowRequiredOnly(fields: QField[]): QField[] {
  return fields.map((f) => (f.required && !LINK_FLOW_REQUIRED_FIELD_IDS.has(f.id) ? { ...f, required: false } : f))
}

/** Returns an error message when required answers are missing; otherwise null.
 *  A payload passes when it answers the current questions for the category
 *  OR the exact frozen pre-p418 template for that raw category (an older
 *  app or site still posting the old questions). Presence-only, exactly as
 *  before: a yes/no No counts, option values are not re-judged, and the
 *  answers are stored verbatim. A rejection names the first missing
 *  current question, never a legacy one.
 */
export function validateQuestionnaireAnswers(
  category: string,
  answers: Record<string, unknown>,
  opts?: { linkFlow?: boolean },
): string | null {
  const stored = answers && typeof answers === 'object' ? answers : {}
  const current = questionnaireForService(category || '')
  const legacy = legacyQuestionnaireForService(category || '')
  const missing = firstMissingRequired(opts?.linkFlow ? linkFlowRequiredOnly(current) : current, stored)
  if (!missing) return null
  if (!firstMissingRequired(opts?.linkFlow ? linkFlowRequiredOnly(legacy) : legacy, stored)) return null
  return `Please answer: ${missing.label}`
}
