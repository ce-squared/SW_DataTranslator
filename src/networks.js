// Council network layers, queried automatically when data is fetched for an area.
// - `url`: an ArcGIS layer (…/FeatureServer/N or …/MapServer/N). No sign-in needed.
// - `kx`: a layer on a Koordinates data service ([host, layer id]). Needs the user's own free API key for that host,
//   entered in the app (Map layers tool) and kept on their computer only.
// - `ll`: rough [west, south, east, north] of the council's area, so layers from elsewhere are not asked at all.
// Sources checked 3 Dec 2026. Layer ids and addresses can change; a layer that fails is skipped and reported.
const HCC = 'https://services1.arcgis.com/R6s0QqCMQdwKY6yp/arcgis/rest/services/', hcc = (name, svc) => ({ council: 'Hamilton', name: `Hamilton ${name}`, url: `${HCC}${svc}/FeatureServer/0`, ll: [175.15, -37.87, 175.37, -37.68] });
const SW = 'https://services9.arcgis.com/pQ2VGNXWHZ4WkdmW/arcgis/rest/services/ThreeWatersPublic/FeatureServer/', sw = (name, id) => ({ council: 'South Waikato', name: `South Waikato ${name}`, url: SW + id, ll: [175.45, -38.65, 176.25, -37.85] });
const TP = 'https://services7.arcgis.com/S7DHOirgbYgdtrbR/ArcGIS/rest/services/', tp = (name, svc) => ({ council: 'Taupō', name: `Taupō ${name}`, url: `${TP}${svc}/FeatureServer/0`, ll: [175.2, -39.35, 176.7, -38.2] });
const MP = 'https://services6.arcgis.com/EU3vB12T67eDdisL/ArcGIS/rest/services/', mp = (name, svc) => ({ council: 'Matamata-Piako', name: `Matamata-Piako ${name}`, url: `${MP}${svc}/FeatureServer/0`, ll: [175.35, -38.0, 176.05, -37.35] });
const wdc = (name, id) => ({ council: 'Waikato District', name: `Waikato District ${name}`, kx: ['data.waikatodistrict.govt.nz', id], ll: [174.55, -38.0, 175.65, -37.0] });
export const NETWORK_SOURCES = [
  // Hamilton City Council: the layers behind its public "3 Waters" viewer
  hcc('stormwater mains', 'StormwaterMain'), hcc('stormwater channels', 'StormwaterChannel'), hcc('stormwater catchpit leads', 'StormwaterCatchpitLead'), hcc('stormwater manholes', 'StormwaterManhole'), hcc('stormwater catchpits', 'StormwaterCatchpit'), hcc('stormwater inlets', 'StormwaterInlet'), hcc('stormwater outlets', 'StormwaterOutlet'),
  hcc('wastewater mains', 'WastewaterMain'), hcc('wastewater rising mains', 'WastewaterRisingMain'), hcc('wastewater manholes', 'WastewaterManhole'), hcc('wastewater pump stations', 'WastewaterPumpStation'),
  hcc('water mains', 'WaterMain'), hcc('water hydrants', 'WaterHydrant'), hcc('water valves', 'WaterValve'),
  // Waikato District Council: WDC Data Service (composite of Watercare and council data). Needs an API key.
  wdc('stormwater pipes', 124374), wdc('stormwater points', 124375), wdc('wastewater lines', 124377), wdc('wastewater points', 124378), wdc('water supply lines', 124381), wdc('water supply points', 124382),
  // South Waikato District Council
  sw('stormwater lines', 10), sw('stormwater points', 9), sw('wastewater lines', 13), sw('wastewater points', 12), sw('water lines', 6), sw('water points', 5),
  // Taupō District Council and Matamata-Piako District Council (layer number 0 assumed; not confirmed)
  tp('stormwater pipes', 'Stormwater_Pipe'), tp('stormwater points', 'Stormwater_Point'), tp('wastewater pipes', 'Wastewater_Pipe'), tp('water pipes', 'Water_Pipe'),
  mp('stormwater lines', 'StormWaterLine'), mp('stormwater points', 'StormWaterPoint'),
  // ---- Area layers (polygons). Drawn as coloured areas on the ground. `off`: fetched but switched off until wanted.
  // Waipā District Council: flood layers behind its public maps
  ...[['stormwater modelling 2019 flood extent (existing)', 'Stormwater_Modelling_2019_Extent_Existing_Conditions'], ['stormwater modelling 2019 flood extent (climate change)', 'Stormwater_Modelling_2019_Extent_Climate_Change'], ['District Plan flood hazard area', 'WaipaDistrictPlan_SpecialFeature_Area_Flood']].map(([n, svc]) => ({ council: 'Waipā', name: `Waipā ${n}`, url: `https://services9.arcgis.com/OsxSXqmTWVTZQ9ie/arcgis/rest/services/${svc}/FeatureServer/0`, ll: [175.0, -38.3, 175.75, -37.75], credit: 'Waipā District Council', scheme: 'one' })),
  // Waikato District Council: Proposed District Plan natural hazard overlays. Decisions version where a layer id is known,
  // otherwise the Notified (Stage 2, July 2020) version. Check the ePlan for the version with legal effect.
  ...[['high risk flood area (PDP Decisions)', 107043], ['flood plain management area (PDP Decisions)', 107039], ['flood ponding area (PDP Notified)', 104893], ['defended area (PDP Notified)', 104878]].map(([n, id]) => ({ ...wdc(n, id), credit: 'Waikato District Council', scheme: 'one' })),
  // Manaaki Whenua – Landcare Research, LRIS Portal (national; needs the user's own LRIS key; Landcare Data Use Licence)
  { council: 'National', name: 'Land use capability (NZLRI 2021)', kx: ['lris.scinfo.org.nz', 48076], scheme: 'luc', off: true, credit: 'NZLRI LUC 2021, Manaaki Whenua – Landcare Research' },
  { council: 'National', name: 'Soil classification (FSL v1.1)', kx: ['lris.scinfo.org.nz', 112060], scheme: 'cat', by: 'nzsc|soil.?order|order|class', off: true, credit: 'Fundamental Soil Layer, Manaaki Whenua – Landcare Research' },
  // Hamilton City Council: flood hazard is published as map tiles (Floodviewer), not as areas that can be downloaded here.
  // Waipā District Council: no public layer service found. Its pipes are shown in the council's IntraMaps viewer only;
  // an older open layer now asks for a sign-in. Ask the council for an export, or add a layer address here if one is published.
];
