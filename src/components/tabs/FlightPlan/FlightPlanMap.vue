<template>
    <UiBox :title="$t('flightPlanMap')" type="neutral" collapsible class="flight-plan-map">
        <div ref="mapContainerRef" class="map-container">
            <!-- useLocatedMap makes it focusable: with the focus on it, the arrow keys move the map and + and - zoom it. -->
            <section
                ref="mapRef"
                class="map"
                :aria-label="$t('flightPlanMap')"
                :aria-describedby="instructionsId"
            ></section>
            <output v-if="isLoading" class="map-loading">
                <span class="loading-message">
                    {{ $t("flightPlanLoading") }}
                </span>
            </output>
        </div>
        <div :id="instructionsId" class="mt-2 text-sm text-muted">
            <p>{{ $t("flightPlanMapInstructions") }}</p>
            <p>{{ $t("flightPlanMapKeyboard") }}</p>
        </div>
    </UiBox>
</template>

<script setup lang="ts">
import { ref, useId, watch, type Ref } from "vue";
import type { Coordinate } from "ol/coordinate";
import MapBrowserEvent from "ol/MapBrowserEvent";
import type { Layer } from "ol/layer";
import UiBox from "@/components/elements/UiBox.vue";
import { fromLonLat, toLonLat } from "ol/proj";
import { Feature } from "ol";
import { Point, LineString } from "ol/geom";
import { Vector as LayerVector } from "ol/layer";
import { Vector as SourceVector } from "ol/source";
import { Style, Stroke, Circle, Fill, Text } from "ol/style";
import { DragPan } from "ol/interaction";
import { useFlightPlan } from "@/composables/useFlightPlan";
import { useLocatedMap } from "@/composables/useLocatedMap";
import { getCssVar } from "@/js/utils/cssVar";

const instructionsId = useId();

const {
    waypoints,
    positionalWaypoints,
    selectedWaypointUid,
    planLoads,
    selectWaypoint,
    addWaypointAtLocation,
    updateWaypoint,
} = useFlightPlan();

// Map renders only positional waypoints (lat/lon meaningful); modifier types
// have no horizontal position and would otherwise be plotted at (0, 0).
const sortedWaypoints = positionalWaypoints;

// The map's layers and handlers are added once it exists; see useLocatedMap for where it centres.
const { mapRef, mapContainerRef, mapInstance, isLoading } = useLocatedMap({ onReady: () => setupMapLayers() });
const waypointLayer = ref(null) as Ref<LayerVector<SourceVector<Feature<Point>>> | null>;
const pathLayer = ref(null) as Ref<LayerVector<SourceVector> | null>;
const draggingWaypointUid = ref<string | null>(null);
const dragPanInteraction = ref(null) as Ref<DragPan | null>;
const isDragging = ref(false);
const dragStartCoordinate = ref<Coordinate | null>(null);

// Setup map layers and event handlers
const setupMapLayers = () => {
    if (!mapInstance.value) {
        console.error("Map instance not available");
        return;
    }
    // Set once by initializeMapAtLocation, never replaced, so the handlers below can hold it.
    const { map } = mapInstance.value;
    const isWaypointLayer = (layer: Layer) => layer === waypointLayer.value;

    // Create path line layer (magenta line) - add first so it renders behind waypoints
    pathLayer.value = new LayerVector({
        source: new SourceVector(),
        style: new Style({
            stroke: new Stroke({
                color: getCssVar("--map-route"),
                width: 3,
            }),
        }),
    });
    map.addLayer(pathLayer.value);

    // Create waypoint marker layer with numbered circles - add second so it renders on top
    waypointLayer.value = new LayerVector({
        source: new SourceVector(),
    });
    map.addLayer(waypointLayer.value);

    // Get reference to the default DragPan interaction
    map.getInteractions().forEach((interaction) => {
        if (interaction instanceof DragPan) {
            dragPanInteraction.value = interaction;
        }
    });

    // Manual drag handling using pointer events
    // Handle pointer down - start dragging
    // pointerdown / pointerup are dispatched by the map, but Map.on() does not declare them;
    // addEventListener is what on() registers through.
    map.addEventListener("pointerdown", (event) => {
        if (!(event instanceof MapBrowserEvent)) {
            return;
        }
        const feature = map.forEachFeatureAtPixel(event.pixel, (feat) => feat, {
            layerFilter: isWaypointLayer,
        });

        if (feature) {
            const waypointUid = feature.get("waypointUid");
            if (waypointUid) {
                // Prevent default map dragging
                event.preventDefault();

                // Start dragging this waypoint
                isDragging.value = true;
                draggingWaypointUid.value = waypointUid;
                dragStartCoordinate.value = event.coordinate;

                // Disable map panning
                if (dragPanInteraction.value) {
                    dragPanInteraction.value.setActive(false);
                }
            }
        }
    });

    // Handle pointer move - update waypoint position during drag
    map.on("pointermove", (event: MapBrowserEvent) => {
        if (isDragging.value && draggingWaypointUid.value) {
            // Update the feature position in real-time
            const features = waypointLayer.value?.getSource()?.getFeatures() ?? [];
            const feature = features.find((f) => f.get("waypointUid") === draggingWaypointUid.value);

            if (feature) {
                // Update feature geometry; waypoint markers are always Points.
                feature.getGeometry()?.setCoordinates(event.coordinate);

                // Update path in real-time
                updatePathDuringDrag(draggingWaypointUid.value, event.coordinate);
            }
        } else {
            // Update cursor when hovering over waypoints
            const hit = map.hasFeatureAtPixel(event.pixel, {
                layerFilter: isWaypointLayer,
            });
            map.getTargetElement().style.cursor = hit ? "move" : "";
        }
    });

    // Handle pointer up - end dragging
    map.addEventListener("pointerup", (event) => {
        if (!(event instanceof MapBrowserEvent)) {
            return;
        }
        if (isDragging.value && draggingWaypointUid.value && dragStartCoordinate.value) {
            // Check if we actually moved (using pixel distance for consistent UI behavior)
            const startPixel = map.getPixelFromCoordinate(dragStartCoordinate.value);
            const endPixel = map.getPixelFromCoordinate(event.coordinate);
            const pixelDistance = Math.sqrt(
                Math.pow(endPixel[0] - startPixel[0], 2) + Math.pow(endPixel[1] - startPixel[1], 2),
            );

            if (pixelDistance > 3) {
                // Moved more than 3 pixels - treat as drag
                // Get final coordinates
                const coords = toLonLat(event.coordinate);
                const latitude = coords[1];
                const longitude = coords[0];

                // Update waypoint in state
                updateWaypoint(draggingWaypointUid.value, {
                    latitude,
                    longitude,
                });
            } else {
                // It was just a click - select the waypoint
                selectWaypoint(draggingWaypointUid.value);

                // Reset the feature position since we didn't actually drag
                updateMapFeatures(false); // Don't auto-fit on click
            }

            // Clean up dragging state
            isDragging.value = false;
            draggingWaypointUid.value = null;
            dragStartCoordinate.value = null;

            // Re-enable map panning
            if (dragPanInteraction.value) {
                dragPanInteraction.value.setActive(true);
            }
        }
    });

    // Click handler - add new waypoint when clicking on empty map
    map.on("click", (event: MapBrowserEvent) => {
        // Check if a waypoint marker was clicked
        const waypointClicked = map.hasFeatureAtPixel(event.pixel, {
            layerFilter: isWaypointLayer,
        });

        // Only add new waypoint if clicking on empty map (not on a waypoint)
        if (!waypointClicked) {
            const coords = toLonLat(event.coordinate);
            const latitude = coords[1];
            const longitude = coords[0];

            addWaypointAtLocation(latitude, longitude);
        }
    });

    // In a hidden view the map has no size; the first fit is made once it has one.
    map.on("change:size", () => {
        if (fitPending) {
            fitToWaypoints();
        }
    });

    // Initial map update
    updateMapFeatures();
};

// Set while the first fit waits for the map to be visible.
let fitPending = false;

const fitToWaypoints = () => {
    const waypointSource = waypointLayer.value?.getSource();
    const extent = waypointSource?.getExtent();
    if (!mapInstance.value || !waypointSource || waypointSource.isEmpty() || !extent) {
        fitPending = false;
        return;
    }
    const size = mapInstance.value.map.getSize();
    if (!size || size[0] <= 0 || size[1] <= 0) {
        fitPending = true;
        return;
    }
    fitPending = false;
    mapInstance.value.mapView.fit(extent, {
        padding: [50, 50, 50, 50],
        maxZoom: 15,
        duration: moveDuration(),
    });
};

/** How long the map takes to move to a place: at once for a user who asked for reduced motion. */
function moveDuration(): number {
    return globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : 500;
}

// Update path lines during drag in real-time
const updatePathDuringDrag = (draggingUid: string, newCoordinates: Coordinate) => {
    const pathSource = pathLayer.value?.getSource();
    if (!pathSource) {
        return;
    }

    pathSource.clear();

    // Build coordinates array with the updated position for the dragging waypoint
    const coordinates: Coordinate[] = [];
    sortedWaypoints.value.forEach((wp) => {
        let coord;
        if (wp.uid === draggingUid) {
            // Use the current dragged position
            coord = newCoordinates;
        } else {
            // Use the stored position
            coord = fromLonLat([wp.longitude, wp.latitude]);
        }
        coordinates.push(coord);
    });

    // Draw magenta line connecting waypoints
    if (coordinates.length > 1) {
        const lineFeature = new Feature({
            geometry: new LineString(coordinates),
        });
        pathSource.addFeature(lineFeature);
    }
};

// Update map features when waypoints change
const updateMapFeatures = (autoFit = true) => {
    const waypointSource = waypointLayer.value?.getSource();
    const pathSource = pathLayer.value?.getSource();
    if (!waypointSource || !pathSource || !mapInstance.value) {
        return;
    }

    // Clear existing features
    waypointSource.clear();
    pathSource.clear();

    const sorted = sortedWaypoints.value;

    if (!sorted.length) {
        return;
    }

    // Add markers for each waypoint with order numbers
    const coordinates: Coordinate[] = [];
    sorted.forEach((wp) => {
        const coord = fromLonLat([wp.longitude, wp.latitude]);
        coordinates.push(coord);

        // Create numbered marker
        const feature = new Feature({
            geometry: new Point(coord),
            waypointUid: wp.uid,
            waypointOrder: wp.order + 1,
        });

        // Check if this waypoint is selected or being dragged
        const isSelected = selectedWaypointUid.value === wp.uid;
        const isBeingDragged = draggingWaypointUid.value === wp.uid;

        // Determine color: green for dragging, orange for selected, blue for normal
        let fillColor = getCssVar("--map-waypoint");
        let radius = 10;
        let strokeWidth = 2;
        let fontSize = "bold 12px sans-serif";

        if (isBeingDragged) {
            fillColor = getCssVar("--map-waypoint-dragging");
            radius = 16;
            strokeWidth = 3;
            fontSize = "bold 14px sans-serif";
        } else if (isSelected) {
            fillColor = getCssVar("--map-waypoint-selected");
            radius = 14;
            strokeWidth = 3;
            fontSize = "bold 13px sans-serif";
        }

        // Style with numbered circle
        feature.setStyle(
            new Style({
                image: new Circle({
                    radius: radius,
                    fill: new Fill({
                        color: fillColor,
                    }),
                    stroke: new Stroke({
                        color: getCssVar("--map-waypoint-text"),
                        width: strokeWidth,
                    }),
                }),
                text: new Text({
                    text: String(wp.order + 1),
                    fill: new Fill({
                        color: getCssVar("--map-waypoint-text"),
                    }),
                    font: fontSize,
                }),
            }),
        );

        waypointSource.addFeature(feature);
    });

    // Draw magenta line connecting waypoints in order
    if (coordinates.length > 1) {
        const lineFeature = new Feature({
            geometry: new LineString(coordinates),
        });
        pathSource.addFeature(lineFeature);
    }

    // Auto-fit map to show all waypoints (only if requested)
    if (autoFit) {
        fitToWaypoints();
    }
};

// Watch waypoints and update map (don't auto-fit to prevent zoom changes during drag/edit)
watch(
    () => waypoints.value,
    () => updateMapFeatures(false),
    { deep: true },
);

// A plan loaded from the flight controller or a vehicle is another plan, possibly somewhere else: show it.
watch(planLoads, () => updateMapFeatures(true));

// Watch dragging state and update map to show green marker
watch(
    () => draggingWaypointUid.value,
    (newUid) => {
        if (!mapInstance.value) {
            return;
        }
        // Update map features to show dragging styling (green marker) when drag starts
        // When newUid is null (drag ended), updateMapFeatures will be called by the update handlers
        if (newUid) {
            updateMapFeatures(false); // Don't auto-fit when starting to drag
        }
    },
);

// Watch selected waypoint and update map focus
watch(
    () => selectedWaypointUid.value,
    (selectedUid) => {
        if (!mapInstance.value || !selectedUid) {
            return;
        }

        // Update map features to show selection styling (don't auto-fit)
        updateMapFeatures(false);

        // Find the selected waypoint and pan to it
        const selectedWaypoint = sortedWaypoints.value.find((wp) => wp.uid === selectedUid);
        if (selectedWaypoint) {
            const coord = fromLonLat([selectedWaypoint.longitude, selectedWaypoint.latitude]);

            // Smoothly animate to the selected waypoint
            mapInstance.value.mapView.animate({
                center: coord,
                duration: moveDuration(),
            });
        }
    },
);
</script>

<style lang="less">
@import (reference) "@/css/located-map.less";

.flight-plan-map {
    display: flex;
    flex-direction: column;
    height: 100%;

    & > div:last-child {
        flex: 1;
        min-height: 0;
    }

    .located-map-frame();

    .map .ol-viewport {
        outline: none;
    }

    .map-container {
        flex: 1;
        min-height: 480px;
    }

    .loading-message {
        font-size: 1rem;
        font-weight: 500;
    }

    @media (max-width: 1055px) {
        .map-container {
            min-height: 320px;
        }
    }
}
</style>
