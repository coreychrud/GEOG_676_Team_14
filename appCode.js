// ============================================================
// DATA CENTER SITE SUITABILITY ANALYSIS
// Google Earth Engine - County-Based, Single-Layer Version
//
// All controls (slope, population density, datacenter size,
// power access, land cover, water stress, natural disasters)
// feed ONE suitability layer.
// The layer is colored by a 0-1 suitability score.
// The selected county is outlined, and everything outside it
// is dimmed.
//
// UPDATE: scores are now spread across the whole color ramp.
//  - Water stress score is normalized to the slider limit.
//  - Colors can be stretched to the 5th-95th percentile of the
//    passing blocks in the selected county (checkbox), so red
//    means "worst in this county" and green "best in this county".
// ============================================================


// ============================================================
// 1. BOUNDARIES, COUNTIES, AND ANALYSIS GRID
// ============================================================

var usa = ee.FeatureCollection('USDOS/LSIB_SIMPLE/2017')
  .filter(ee.Filter.eq('country_na', 'United States'));

var analysisProjection = ee.Projection('EPSG:5070');

// Every suitability input is resampled onto this one base grid
// so all filters line up exactly. Datacenter-sized blocks are
// then built from these cells (see updateMap).
var GRID_SCALE = 30; // base analysis cell (meters). Raise to 50 or 100 if it is too slow.
var analysisGrid = analysisProjection.atScale(GRID_SCALE);

var counties = ee.FeatureCollection('TIGER/2018/Counties');
var states = ee.FeatureCollection('TIGER/2018/States');

// County dropdown labels include the state, e.g.
// "Travis, TX [48453]". Many counties share a name.
var stateLookup = ee.Dictionary.fromLists(
  states.aggregate_array('STATEFP'),
  states.aggregate_array('STUSPS')
);

var countiesWithLabels = counties.map(function(feature) {
  var label = ee.String(feature.get('NAME'))
    .cat(', ')
    .cat(ee.String(stateLookup.get(feature.get('STATEFP'))))
    .cat(' [')
    .cat(ee.String(feature.get('GEOID')))
    .cat(']');
  return feature.set('dropdown_label', label);
});

var DEFAULT_COUNTY_GEOID = '48453'; // Travis County, TX

var defaultCounty = ee.Feature(
  counties.filter(ee.Filter.eq('GEOID', DEFAULT_COUNTY_GEOID)).first()
);


// ============================================================
// 2. ELEVATION AND SLOPE
// ============================================================

var dem = ee.Image('USGS/3DEP/10m').select('elevation');

// No clip(usa): clipping to the national boundary is expensive
// and unnecessary because everything is clipped to the county.
var slope = ee.Terrain.slope(dem).rename('slope');


// ============================================================
// 3. POPULATION DENSITY (WorldPop 2025, people per sq. mile)
// ============================================================

var populationCollection = ee.ImageCollection(
  'WorldPop/GP/100m/R2025A/v1/pop'
)
  .filter(ee.Filter.eq('year', 2025))
  .filterBounds(usa.geometry());

var populationProjection = ee.Image(
  populationCollection.first()
).select('population').projection();

var populationCount = populationCollection
  .mosaic()
  .setDefaultProjection(populationProjection)
  .select('population');

var SQUARE_METERS_PER_SQUARE_MILE = 2589988.110336;

// pixelArea() is evaluated in whatever projection the map
// requests, so at most zoom levels the divisor would not match
// the WorldPop cell the count belongs to. Pinning it to the
// source projection gives the true area of each WorldPop cell.
var nativePixelArea = ee.Image.pixelArea().reproject(populationProjection);

var populationDensity = populationCount
  .divide(nativePixelArea)
  .multiply(SQUARE_METERS_PER_SQUARE_MILE)
  .rename('people_per_sq_mile')
  // WorldPop R2025A is a constrained product: cells with no
  // buildings are left masked instead of set to 0. Treat them as
  // 0 people, otherwise all empty rural land (the best sites)
  // fails the population filter. Open water is removed by the
  // land cover filter instead.
  .unmask(0, false);


// ============================================================
// 4. NATURAL DISASTER DATA
// ============================================================

var disasterProjection = analysisProjection.atScale(1000);

// ---- 4A. Flood risk: WRI Aqueduct v4 ----

var aqueduct = ee.FeatureCollection(
  'WRI/Aqueduct_Water_Risk/V4/baseline_annual'
).filterBounds(usa.geometry());

var mediumHighOrHighRiverFloodZones = aqueduct.filter(
  ee.Filter.gte('rfr_cat', 3)
);

var mediumHighOrHighCoastalFloodZones = aqueduct.filter(
  ee.Filter.gte('cfr_cat', 3)
);

var floodRasterBase = ee.Image(0)
  .byte()
  .setDefaultProjection(disasterProjection);

var riverFloodRisk = floodRasterBase
  .paint(mediumHighOrHighRiverFloodZones, 1)
  .gt(0)
  .unmask(0, false);

var coastalFloodRisk = floodRasterBase
  .paint(mediumHighOrHighCoastalFloodZones, 1)
  .gt(0)
  .unmask(0, false);

var floodRisk = riverFloodRisk
  .or(coastalFloodRisk)
  .unmask(0, false)
  .rename('flood_risk');

// ---- 4B. Wildfire risk: USDA Wildfire Risk to Communities ----

var wildfireCollection = ee.ImageCollection('USDA/WRC/v0');

var wildfireProjection = ee.Image(
  wildfireCollection.first()
).select('WHP').projection();

var wildfireData = wildfireCollection
  .mosaic()
  .setDefaultProjection(wildfireProjection);

var rawWildfire = wildfireData.select('WHP');

var WILDFIRE_THRESHOLD = 50;

var wildfireRisk = rawWildfire
  .gte(WILDFIRE_THRESHOLD)
  .unmask(0, false)
  .rename('wildfire_risk');

// ---- 4C. Historical hurricane tracks: NOAA IBTrACS ----

var ibtracs = ee.FeatureCollection('NOAA/IBTrACS/v4');

var hurricanePoints = ibtracs
  .filter(ee.Filter.gte('SEASON', 1980))
  .filter(ee.Filter.inList('BASIN', ['NA', 'EP']));

var hurricanePointsNearUSA = hurricanePoints
  .filterBounds(usa.geometry());

var hurricaneStormIDs = ee.List(
  hurricanePointsNearUSA.aggregate_array('SID')
).distinct();

var relevantHurricanePoints = hurricanePoints.filter(
  ee.Filter.inList('SID', hurricaneStormIDs)
);

var hurricaneTracks = ee.FeatureCollection(
  hurricaneStormIDs.map(function(stormID) {

    var stormPoints = relevantHurricanePoints
      .filter(ee.Filter.eq('SID', stormID))
      .sort('ISO_TIME');

    var coordinates = stormPoints.geometry().coordinates();

    var trackLine = ee.Geometry.LineString(coordinates);

    return ee.Feature(trackLine, {'SID': stormID});

  })
);

var hurricaneRaster = ee.Image(0)
  .byte()
  .setDefaultProjection(disasterProjection)
  .paint(hurricaneTracks, 1);

var HURRICANE_BUFFER_METERS = 50000;

var hurricaneRisk = hurricaneRaster
  .focal_max({
    radius: HURRICANE_BUFFER_METERS,
    units: 'meters'
  })
  .gt(0)
  .unmask(0, false)
  .rename('hurricane_risk');

// ---- 4D. Combined disaster risk ----

var disasterRisk = wildfireRisk
  .or(floodRisk)
  .or(hurricaneRisk)
  .unmask(0, false)
  .toByte()
  .rename('disaster_risk');


// ============================================================
// 4E. POWER PLANTS (WRI Global Power Plant Database)
// ============================================================

// Data centers need a large, reliable power supply. Distance
// to the nearest plant above a chosen capacity is used as a
// stand-in for grid access (transmission lines and substations
// are not in the Earth Engine catalog).
var powerPlants = ee.FeatureCollection('WRI/GPPD/power_plants')
  .filter(ee.Filter.eq('country', 'USA'));

// Distance is computed on a coarser grid, then sampled onto the
// base grid. 250 m is plenty for distances measured in km.
var POWER_DISTANCE_SCALE = 250;


// ============================================================
// 4F. LAND COVER (NLCD 2021) AND PROTECTED AREAS (WDPA)
// ============================================================

// NLCD covers the lower 48 states only. Cells with no land
// cover data (Alaska, Hawaii) pass this filter rather than
// blanking out the whole county.
var landcover = ee.ImageCollection('USGS/NLCD_RELEASES/2021_REL/NLCD')
  .first()
  .select('landcover');

// 11 open water, 12 ice/snow, 90 woody wetlands, 95 herbaceous wetlands
var WATER_WETLAND_CLASSES = [11, 12, 90, 95];
// 23 developed medium intensity, 24 developed high intensity
var DEVELOPED_CLASSES = [23, 24];

function landcoverIsNot(classes) {
  var hit = ee.Image(0);
  classes.forEach(function(c) {
    hit = hit.or(landcover.eq(c));
  });
  return hit.not().unmask(1, false);
}

var notWaterOrWetland = landcoverIsNot(WATER_WETLAND_CLASSES);
var notDeveloped = landcoverIsNot(DEVELOPED_CLASSES);

var protectedAreas = ee.FeatureCollection('WCMC/WDPA/current/polygons')
  .filter(ee.Filter.neq('STATUS', 'Proposed'));


// ============================================================
// 4G. WATER STRESS (WRI Aqueduct v4 baseline water stress)
// ============================================================

// bws_cat: 0 low, 1 low-medium, 2 medium-high, 3 high,
// 4 extremely high, -1 arid and low water use. Arid areas are
// treated as extremely high, since there is little water to use.
// Areas with no rating are left masked (they fail the filter).
var waterStress = ee.Image()
  .float()
  .paint(aqueduct.filter(ee.Filter.gte('bws_cat', -1)), 'bws_cat')
  .setDefaultProjection(disasterProjection);

waterStress = waterStress
  .where(waterStress.eq(-1), 4)
  .rename('water_stress');

var WATER_STRESS_LABELS = [
  'Low', 'Low-medium', 'Medium-high', 'High', 'Extremely high'
];


// ============================================================
// 5. PUT EVERY INPUT ON THE SAME BASE GRID
// ============================================================

// Slope: resample the 10 m DEM to the 30 m grid first, then
// compute slope on that grid. Averaging 10 m slope into each
// cell with reduceResolution ran out of Earth Engine memory on
// a whole county ("User memory limit exceeded"), so the
// suitability layer never drew. Tested on Travis County.
var slopeGrid = ee.Terrain.slope(
  dem.resample('bilinear').reproject(analysisGrid)
).rename('slope');

var popDensityGrid = populationDensity.reproject(analysisGrid);

var disasterGrid = disasterRisk.reproject(analysisGrid);

var notWaterOrWetlandGrid = notWaterOrWetland.reproject(analysisGrid);

var notDevelopedGrid = notDeveloped.reproject(analysisGrid);

var waterStressGrid = waterStress.reproject(analysisGrid);


// ============================================================
// 6. INITIAL UI VALUES
// ============================================================

var INITIAL_SLOPE = 5;
var INITIAL_POPULATION = 500;
var INITIAL_DATACENTER_SIZE = 1000000;
var INITIAL_POWER_DISTANCE_KM = 20;
var INITIAL_PLANT_CAPACITY_MW = 100;
var INITIAL_WATER_STRESS = 2; // up to Medium-high

var selectedCountyGEOID = DEFAULT_COUNTY_GEOID;

var SCORE_PALETTE = ['d73027', 'fee08b', '1a9850']; // red -> yellow -> green

// Counts map updates so a slow, older color-range result can
// never overwrite the colors of a newer update.
var updateCounter = 0;


// ============================================================
// 7. CONTROLS
// ============================================================

var countyDropdown = ui.Select({
  items: ['Loading counties...'],
  placeholder: 'Select a county',
  style: {stretch: 'horizontal'}
});

var countyLabel = ui.Label('Currently viewing: Travis, TX');

// Slope

var slopeSlider = ui.Slider({
  min: 0,
  max: 90,
  value: INITIAL_SLOPE,
  step: 0.01,
  style: {stretch: 'horizontal'}
});

var slopeTextbox = ui.Textbox({
  value: String(INITIAL_SLOPE),
  style: {width: '75px'}
});

// Population

var populationSlider = ui.Slider({
  min: 0,
  max: 5000,
  value: INITIAL_POPULATION,
  step: 25,
  style: {stretch: 'horizontal'}
});

var populationLabel = ui.Label(
  'Maximum population density: 500 people/sq. mile'
);

var populationOverlayCheckbox = ui.Checkbox({
  label: 'Show population density reference layer',
  value: false
});

// Datacenter size

var MIN_DATACENTER_SIZE = 100000;
var MAX_DATACENTER_SIZE = 20000000;
var DATACENTER_SIZE_STEP = 100000;

var datacenterSizeSlider = ui.Slider({
  min: MIN_DATACENTER_SIZE,
  max: MAX_DATACENTER_SIZE,
  value: INITIAL_DATACENTER_SIZE,
  step: DATACENTER_SIZE_STEP,
  style: {stretch: 'horizontal'}
});

var datacenterSizeTextbox = ui.Textbox({
  value: String(INITIAL_DATACENTER_SIZE),
  style: {width: '115px'}
});

var datacenterSizeLabel = ui.Label(
  'Datacenter Size: 1,000,000 sq. ft.'
);

// Disasters (a filter on the main layer, not a separate layer)

var disasterCheckbox = ui.Checkbox({
  label: 'Exclude natural disaster zones',
  value: false
});

// Power

var powerDistanceSlider = ui.Slider({
  min: 1,
  max: 50,
  value: INITIAL_POWER_DISTANCE_KM,
  step: 1,
  style: {stretch: 'horizontal'}
});

var powerDistanceLabel = ui.Label(
  'Maximum distance to a power plant: ' + INITIAL_POWER_DISTANCE_KM + ' km'
);

var plantCapacitySlider = ui.Slider({
  min: 0,
  max: 1000,
  value: INITIAL_PLANT_CAPACITY_MW,
  step: 50,
  style: {stretch: 'horizontal'}
});

var plantCapacityLabel = ui.Label(
  'Only count plants of at least ' + INITIAL_PLANT_CAPACITY_MW + ' MW'
);

var powerPlantsCheckbox = ui.Checkbox({
  label: 'Show power plants',
  value: true
});

// Land cover

var waterWetlandCheckbox = ui.Checkbox({
  label: 'Exclude open water and wetlands',
  value: true
});

var developedCheckbox = ui.Checkbox({
  label: 'Exclude medium and high intensity development',
  value: true
});

var protectedCheckbox = ui.Checkbox({
  label: 'Exclude protected areas (parks, refuges, etc.)',
  value: true
});

// Water stress

var waterStressSlider = ui.Slider({
  min: 0,
  max: 4,
  value: INITIAL_WATER_STRESS,
  step: 1,
  style: {stretch: 'horizontal'}
});

var waterStressLabel = ui.Label(
  'Highest water stress allowed: ' + WATER_STRESS_LABELS[INITIAL_WATER_STRESS]
);

// Color stretch

var stretchCheckbox = ui.Checkbox({
  label: "Stretch colors to this county's score range",
  value: true
});


// ============================================================
// 8. MAP LAYERS
// ============================================================

// Placeholders. updateMap() fills in the real images.
var placeholder = ee.Image(0).selfMask();

// Optional reference layer (not part of the suitability result).
var populationOverlayLayer = ui.Map.Layer(
  placeholder,
  {
    min: 0,
    max: 5000,
    palette: ['1a9850', 'ffffbf', 'fdae61', 'd73027']
  },
  'Population Density (people per sq. mile)',
  false
);

// Dims everything outside the selected county.
var outsideCountyLayer = ui.Map.Layer(
  placeholder,
  {min: 0, max: 1, palette: ['000000']},
  'Outside County (dimmed)',
  true,
  0.45
);

// THE suitability layer. Slope, population, datacenter size,
// and disaster filters all change this one layer.
var suitabilityLayer = ui.Map.Layer(
  placeholder,
  {min: 0, max: 1, palette: SCORE_PALETTE},
  'Suitable Sites',
  true,
  0.5 // 0 = invisible, 1 = solid. Adjustable with the panel slider.
);

// County boundary line, drawn on top.
var countyOutlineLayer = ui.Map.Layer(
  placeholder,
  {palette: ['000000']},
  'County Outline',
  true
);

// Power plants in and near the selected county.
var powerPlantsLayer = ui.Map.Layer(
  ee.FeatureCollection([]),
  {color: '6a0dad'},
  'Power Plants',
  true
);

Map.layers().reset([
  populationOverlayLayer,
  outsideCountyLayer,
  suitabilityLayer,
  countyOutlineLayer,
  powerPlantsLayer
]);


// ============================================================
// 9. MAIN UPDATE FUNCTION
// ============================================================

// Legend text depends on the color mode. The labels are created
// in section 11; this function is only called after that.
var legendLowLabel;
var legendHighLabel;

function applyLegendMode(stretched) {
  if (!legendLowLabel || !legendHighLabel) {
    return;
  }
  legendLowLabel.setValue(stretched ? 'Relatively marginal' : 'Marginal (0)');
  legendHighLabel.setValue(stretched ? 'Relatively best' : 'Best (1)');
}

function updateMap(centerOnCounty) {

  var myUpdate = ++updateCounter;

  var selectedCounty = ee.Feature(
    counties.filter(ee.Filter.eq('GEOID', selectedCountyGEOID)).first()
  );
  var countyGeometry = selectedCounty.geometry();
  var countyFC = ee.FeatureCollection([selectedCounty]);

  var slopeThreshold = slopeSlider.getValue();
  var maxPopulation = populationSlider.getValue();
  var excludeDisasters = disasterCheckbox.getValue();
  var datacenterSize = datacenterSizeSlider.getValue();
  var maxPowerDistanceKm = powerDistanceSlider.getValue();
  var minPlantCapacity = plantCapacitySlider.getValue();
  var maxWaterStress = waterStressSlider.getValue();

  var maxPowerDistanceMeters = maxPowerDistanceKm * 1000;


  // ---- POWER: distance to the nearest qualifying plant ----

  // Plants just outside the county still count, so search a
  // buffer around it.
  var nearbyPlants = powerPlants
    .filter(ee.Filter.gte('capacitymw', minPlantCapacity))
    .filterBounds(countyGeometry.buffer(maxPowerDistanceMeters));

  // Cells farther than the limit come back masked.
  var powerDistanceGrid = nearbyPlants
    .distance({searchRadius: maxPowerDistanceMeters, maxError: 100})
    .reproject(analysisProjection.atScale(POWER_DISTANCE_SCALE))
    .reproject(analysisGrid)
    .rename('power_distance');


  // ---- PROTECTED AREAS in this county ----

  var notProtectedGrid = ee.Image(1)
    .byte()
    .paint(protectedAreas.filterBounds(countyGeometry), 0)
    .reproject(analysisGrid);


  // ---- A. HARD CONSTRAINTS (all on the base grid) ----

  var suitable = slopeGrid.lte(slopeThreshold)
    .and(popDensityGrid.lte(maxPopulation))
    .and(powerDistanceGrid.lte(maxPowerDistanceMeters))
    .and(waterStressGrid.lte(maxWaterStress));

  if (excludeDisasters) {
    suitable = suitable.and(disasterGrid.eq(0));
  }

  if (waterWetlandCheckbox.getValue()) {
    suitable = suitable.and(notWaterOrWetlandGrid);
  }

  if (developedCheckbox.getValue()) {
    suitable = suitable.and(notDevelopedGrid);
  }

  if (protectedCheckbox.getValue()) {
    suitable = suitable.and(notProtectedGrid);
  }

  // Outside the county and missing data count as unsuitable,
  // so a footprint cannot hang over the county line or onto
  // cells with no data.
  suitable = suitable
    .rename('suitable')
    .clip(countyGeometry)
    .unmask(0, false)
    .reproject(analysisGrid);


  // ---- B. DATACENTER FOOTPRINT AS SQUARE BLOCKS ----

  var SQUARE_FEET_TO_SQUARE_METERS = 0.09290304;

  var sideMeters = Math.sqrt(datacenterSize * SQUARE_FEET_TO_SQUARE_METERS);

  // Never build blocks finer than the base grid.
  var blockSize = Math.max(sideMeters, GRID_SCALE);

  // Grid whose cells are exactly one datacenter footprint wide.
  var blockGrid = analysisProjection.atScale(blockSize);

  var maxPixelsPerBlock = Math.ceil(Math.pow(blockSize / GRID_SCALE + 2, 2));

  // A block is suitable only if EVERY base cell inside it passes
  // every filter (min of a 0/1 image).
  var suitableBlocks = suitable
    .reduceResolution({
      reducer: ee.Reducer.min(),
      maxPixels: maxPixelsPerBlock
    })
    .reproject(blockGrid)
    .eq(1);


  // ---- C. SUITABILITY SCORE (0 = marginal, 1 = best) ----

  // Headroom under each threshold: flat, sparsely populated
  // land scores highest; land right at a limit scores lowest.
  var slopeScore = slopeGrid
    .divide(Math.max(slopeThreshold, 0.1))
    .multiply(-1).add(1)
    .clamp(0, 1);

  var populationScore = popDensityGrid
    .divide(Math.max(maxPopulation, 1))
    .multiply(-1).add(1)
    .clamp(0, 1);

  // Closer to power is better.
  var powerScore = powerDistanceGrid
    .divide(maxPowerDistanceMeters)
    .multiply(-1).add(1)
    .clamp(0, 1);

  // Lower water stress is better. FIX: normalized to the slider
  // limit (like the other three components) instead of the fixed
  // maximum of 4, which put a floor under this score and kept the
  // total from ever reaching the red end of the palette.
  var waterScore = waterStressGrid
    .divide(Math.max(maxWaterStress, 1))
    .multiply(-1).add(1)
    .clamp(0, 1);

  var score = slopeScore
    .add(populationScore)
    .add(powerScore)
    .add(waterScore)
    .divide(4)
    .rename('suitability');


  // ---- D. UPDATE THE SINGLE SUITABILITY LAYER ----

  // Color each block by the average score of the cells inside it.
  var scoreBlocks = score
    .reduceResolution({
      reducer: ee.Reducer.mean(),
      maxPixels: maxPixelsPerBlock
    })
    .reproject(blockGrid);

  var finalScore = scoreBlocks.updateMask(suitableBlocks);

  suitabilityLayer.setEeObject(finalScore);

  suitabilityLayer.setName(
    'Suitable Sites | Slope <= ' + slopeThreshold.toFixed(2) +
    ' deg | Pop <= ' + maxPopulation.toLocaleString() +
    '/sq mi | ' + datacenterSize.toLocaleString() + ' sq. ft.' +
    ' | Power <= ' + maxPowerDistanceKm + ' km (' + minPlantCapacity + '+ MW)' +
    ' | Water stress <= ' + WATER_STRESS_LABELS[maxWaterStress] +
    (excludeDisasters ? ' | No disaster zones' : '')
  );


  // ---- D2. COLOR STRETCH ----

  if (stretchCheckbox.getValue()) {

    applyLegendMode(true);

    // 5th and 95th percentile of the passing blocks in this
    // county become the ends of the color ramp. The layer keeps
    // its current colors until the result arrives.
    var percentiles = finalScore.reduceRegion({
      reducer: ee.Reducer.percentile([5, 95]),
      geometry: countyGeometry,
      scale: blockSize,
      crs: analysisProjection,
      maxPixels: 1e9,
      bestEffort: true,
      tileScale: 4
    });

    percentiles.evaluate(function(p, error) {

      // A newer update has started; ignore this result.
      if (myUpdate !== updateCounter) {
        return;
      }

      if (error || !p) {
        return;
      }

      var lo = p.suitability_p5;
      var hi = p.suitability_p95;

      // No passing blocks, or no usable spread.
      if (lo === null || hi === null ||
          lo === undefined || hi === undefined) {
        return;
      }

      if (hi <= lo) {
        // All blocks score about the same: show one flat color.
        hi = lo + 0.05;
      }

      suitabilityLayer.setVisParams({
        min: lo,
        max: hi,
        palette: SCORE_PALETTE
      });

    });

  } else {

    applyLegendMode(false);

    suitabilityLayer.setVisParams({
      min: 0,
      max: 1,
      palette: SCORE_PALETTE
    });

  }


  // ---- POWER PLANTS LAYER ----

  powerPlantsLayer.setEeObject(nearbyPlants);
  powerPlantsLayer.setShown(powerPlantsCheckbox.getValue());


  // ---- E. COUNTY OUTLINE AND DIMMED SURROUNDINGS ----

  countyOutlineLayer.setEeObject(
    ee.Image().byte().paint({
      featureCollection: countyFC,
      color: 1,
      width: 3
    })
  );

  outsideCountyLayer.setEeObject(
    ee.Image.constant(1).byte().paint(countyFC, 0).selfMask()
  );


  // ---- F. POPULATION REFERENCE LAYER ----

  populationOverlayLayer.setEeObject(
    popDensityGrid.clip(countyGeometry)
  );

  populationOverlayLayer.setShown(populationOverlayCheckbox.getValue());


  // ---- G. RECENTER ----

  if (centerOnCounty) {
    // No fixed zoom, so large counties are fully in view.
    Map.centerObject(selectedCounty);
  }

}


// ============================================================
// 10. EVENT LISTENERS
// ============================================================

countyDropdown.onChange(function(value) {

  if (!value) {
    return;
  }

  var match = value.match(/\[(\d+)\]$/);

  if (!match) {
    print('Could not extract GEOID from:', value);
    return;
  }

  selectedCountyGEOID = match[1];

  countyLabel.setValue(
    'Currently viewing: ' + value.replace(/\s*\[\d+\]$/, '')
  );

  updateMap(true);

});

slopeSlider.onChange(function(value) {
  slopeTextbox.setValue(Number(value).toFixed(2), false);
  updateMap(false);
});

slopeTextbox.onChange(function(text) {

  var num = Number(text);

  if (!isNaN(num) && isFinite(num) && num >= 0 && num <= 90) {

    num = Math.round(num * 100) / 100;
    slopeSlider.setValue(num, false);
    slopeTextbox.setValue(num.toFixed(2), false);
    updateMap(false);

  } else {

    slopeTextbox.setValue(Number(slopeSlider.getValue()).toFixed(2), false);

  }

});

populationSlider.onChange(function(value) {
  populationLabel.setValue(
    'Maximum population density: ' +
    value.toLocaleString() + ' people/sq. mile'
  );
  updateMap(false);
});

populationOverlayCheckbox.onChange(function(value) {
  populationOverlayLayer.setShown(value);
});

datacenterSizeSlider.onChange(function(value) {
  datacenterSizeTextbox.setValue(String(value), false);
  datacenterSizeLabel.setValue(
    'Datacenter Size: ' + value.toLocaleString() + ' sq. ft.'
  );
  updateMap(false);
});

datacenterSizeTextbox.onChange(function(text) {

  var num = Number(text.replace(/,/g, ''));

  if (
    !isNaN(num) && isFinite(num) &&
    num >= MIN_DATACENTER_SIZE && num <= MAX_DATACENTER_SIZE
  ) {

    num = Math.round(num / DATACENTER_SIZE_STEP) * DATACENTER_SIZE_STEP;
    num = Math.max(MIN_DATACENTER_SIZE, Math.min(MAX_DATACENTER_SIZE, num));

    datacenterSizeSlider.setValue(num, false);
    datacenterSizeTextbox.setValue(String(num), false);
    datacenterSizeLabel.setValue(
      'Datacenter Size: ' + num.toLocaleString() + ' sq. ft.'
    );
    updateMap(false);

  } else {

    datacenterSizeTextbox.setValue(
      String(datacenterSizeSlider.getValue()),
      false
    );

  }

});

disasterCheckbox.onChange(function(value) {
  updateMap(false);
});

powerDistanceSlider.onChange(function(value) {
  powerDistanceLabel.setValue(
    'Maximum distance to a power plant: ' + value + ' km'
  );
  updateMap(false);
});

plantCapacitySlider.onChange(function(value) {
  plantCapacityLabel.setValue(
    'Only count plants of at least ' + value + ' MW'
  );
  updateMap(false);
});

powerPlantsCheckbox.onChange(function(value) {
  powerPlantsLayer.setShown(value);
});

waterWetlandCheckbox.onChange(function() {
  updateMap(false);
});

developedCheckbox.onChange(function() {
  updateMap(false);
});

protectedCheckbox.onChange(function() {
  updateMap(false);
});

waterStressSlider.onChange(function(value) {
  waterStressLabel.setValue(
    'Highest water stress allowed: ' + WATER_STRESS_LABELS[value]
  );
  updateMap(false);
});

stretchCheckbox.onChange(function() {
  updateMap(false);
});


// ============================================================
// 11. UI PANEL
// ============================================================

function sectionLabel(text, topMargin) {
  return ui.Label({
    value: text,
    style: {fontWeight: 'bold', margin: topMargin + ' 0 5px 0'}
  });
}

// Opacity of the suitability layer.

var opacitySlider = ui.Slider({
  min: 0.1,
  max: 1,
  value: 0.5,
  step: 0.05,
  style: {stretch: 'horizontal'},
  onChange: function(value) {
    suitabilityLayer.setOpacity(value);
  }
});

// Legend for the suitability score.

var legendGradient = ee.Image.pixelLonLat()
  .select('longitude')
  .multiply(0.01)
  .visualize({min: 0, max: 1, palette: SCORE_PALETTE});

var legendBar = ui.Thumbnail({
  image: legendGradient,
  params: {bbox: [0, 0, 100, 8], dimensions: '300x16', format: 'png'},
  style: {stretch: 'horizontal', margin: '0 8px', maxHeight: '24px'}
});

legendLowLabel = ui.Label(
  'Relatively marginal',
  {margin: '0 8px', stretch: 'horizontal'}
);

legendHighLabel = ui.Label('Relatively best', {margin: '0 8px'});

var legendLabels = ui.Panel(
  [legendLowLabel, legendHighLabel],
  ui.Panel.Layout.flow('horizontal')
);

var panel = ui.Panel({

  widgets: [

    ui.Label({
      value: 'DATA CENTER SITE SELECTION',
      style: {fontWeight: 'bold', fontSize: '18px', margin: '0 0 10px 0'}
    }),

    sectionLabel('SELECT COUNTY', '10px'),
    countyDropdown,
    countyLabel,

    sectionLabel('LAND SUITABILITY', '15px'),
    ui.Label('Maximum Slope (degrees):'),
    ui.Panel(
      [slopeSlider, slopeTextbox],
      ui.Panel.Layout.flow('horizontal'),
      {stretch: 'horizontal'}
    ),

    sectionLabel('MAXIMUM POPULATION DENSITY', '15px'),
    populationLabel,
    populationSlider,
    populationOverlayCheckbox,

    sectionLabel('DATACENTER REQUIREMENTS', '15px'),
    datacenterSizeLabel,
    ui.Panel(
      [datacenterSizeSlider, datacenterSizeTextbox],
      ui.Panel.Layout.flow('horizontal'),
      {stretch: 'horizontal'}
    ),

    sectionLabel('POWER ACCESS', '15px'),
    powerDistanceLabel,
    powerDistanceSlider,
    plantCapacityLabel,
    plantCapacitySlider,
    powerPlantsCheckbox,

    sectionLabel('LAND COVER', '15px'),
    waterWetlandCheckbox,
    developedCheckbox,
    protectedCheckbox,

    sectionLabel('WATER STRESS', '15px'),
    waterStressLabel,
    waterStressSlider,

    sectionLabel('NATURAL DISASTER FILTERS', '15px'),
    disasterCheckbox,

    sectionLabel('SUITABILITY LAYER OPACITY', '15px'),
    opacitySlider,

    sectionLabel('SUITABILITY SCORE', '15px'),
    stretchCheckbox,
    legendBar,
    legendLabels

  ],

  layout: ui.Panel.Layout.flow('vertical'),

  // maxHeight keeps the longer panel scrollable on small screens.
  style: {width: '390px', maxHeight: '95%', padding: '12px', position: 'top-left'}

});

Map.add(panel);


// ============================================================
// 12. LOAD COUNTY DROPDOWN OPTIONS
// ============================================================

countiesWithLabels
  .aggregate_array('dropdown_label')
  .distinct()
  .sort()
  .evaluate(function(items, error) {

    if (error) {
      print('Error loading county list:', error);
      return;
    }

    if (!items || items.length === 0) {
      print('No counties were returned.');
      return;
    }

    print('Number of counties loaded:', items.length);

    countyDropdown.items().reset(items);

    var defaultLabel = items.filter(function(item) {
      return item.indexOf('[' + DEFAULT_COUNTY_GEOID + ']') !== -1;
    })[0];

    if (defaultLabel) {

      countyDropdown.setValue(defaultLabel, false);

      countyLabel.setValue(
        'Currently viewing: ' + defaultLabel.replace(/\s*\[\d+\]$/, '')
      );

    } else {
      print('Could not find the default county.');
    }

  });


// ============================================================
// 13. INITIALIZE
// ============================================================

Map.centerObject(defaultCounty, 9);

updateMap(false);


// ============================================================
// 14. DIAGNOSTICS (optional - delete once data is verified)
// ============================================================

var testCounty = defaultCounty.geometry();

print('River flood features in default county:',
  mediumHighOrHighRiverFloodZones.filterBounds(testCounty).size());

print('Coastal flood features in default county:',
  mediumHighOrHighCoastalFloodZones.filterBounds(testCounty).size());

print('Wildfire source image count:', wildfireCollection.size());

print('Wildfire risk values in default county:',
  wildfireRisk.reduceRegion({
    reducer: ee.Reducer.frequencyHistogram(),
    geometry: testCounty,
    scale: 1000,
    crs: analysisProjection,
    maxPixels: 1e9,
    bestEffort: true
  }));

print('Hurricane tracks intersecting default county:',
  hurricaneTracks.filterBounds(testCounty).size());

print('Combined disaster values in default county:',
  disasterRisk.reduceRegion({
    reducer: ee.Reducer.frequencyHistogram(),
    geometry: testCounty,
    scale: 1000,
    crs: analysisProjection,
    maxPixels: 1e9,
    bestEffort: true
  }));

print('Data center suitability application initialized.');
