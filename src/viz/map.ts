import * as d3 from "d3";

import philosophersData from "../data/philosophers.json";
import schoolsData from "../data/schools.json";
import type { Philosopher, School, Era } from "../utils/types";
import { store } from "../utils/store";
import { lifespanProximity } from "../utils/i18n";
import { eraForYear, loadBasemap } from "../utils/eras";

const philosophers = (philosophersData.philosophers as Philosopher[]).slice();
const schools = (schoolsData.schools as School[]).slice();
const schoolById = new Map(schools.map((s) => [s.id, s]));

function colorFor(p: Philosopher): string {
  const sid = p.schools[0];
  return schoolById.get(sid)?.color ?? "#666";
}

function radiusFor(p: Philosopher): number {
  switch (p.influence_tier) {
    case 1:
      return 6;
    case 2:
      return 4.5;
    default:
      return 3.5;
  }
}

type Datum = Philosopher & {
  _x: number;
  _y: number;
  _anchorX: number;
  _anchorY: number;
  _cityKey: string;
};

interface CityGroup {
  key: string;
  nameZh: string;
  nameEn: string;
  anchorX: number;
  anchorY: number;
  members: Datum[];
}

interface LabelCandidate {
  element: SVGTextElement;
  priority: number;
  force: boolean;
  anchorX: number;
  anchorY: number;
  radius: number;
  key: string;
}

interface LabelBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

type LabelSide = "top" | "bottom" | "left" | "right";

interface LabelPlacement {
  x: number;
  y: number;
  anchor: "start" | "middle" | "end";
  box: LabelBox;
  side: LabelSide;
}

type LandLayer = "A" | "B";

function measureRoot(rootEl: HTMLElement): { width: number; height: number } {
  const rect = rootEl.getBoundingClientRect();
  return {
    width: Math.max(
      1,
      Math.round(rect.width || rootEl.clientWidth || window.innerWidth || 320),
    ),
    height: Math.max(
      1,
      Math.round(
        rect.height || rootEl.clientHeight || window.innerHeight * 0.6 || 320,
      ),
    ),
  };
}

function featuresFrom(data: unknown): unknown[] {
  const features = (data as { features?: unknown[] } | null)?.features;
  if (!Array.isArray(features) || features.length === 0) {
    throw new Error("basemap contains no features");
  }
  // The contemporary basemap comes from an ECharts-derived source whose
  // entries contain `geometry` and `properties` but omit the GeoJSON
  // `type: "Feature"` discriminator. d3-geo treats those as empty geometry.
  return features.map((feature) => {
    if (!feature || typeof feature !== "object") return feature;
    const candidate = feature as Record<string, unknown>;
    if (candidate.type === "Feature" || !candidate.geometry) return feature;
    return {
      type: "Feature",
      geometry: candidate.geometry,
      properties: candidate.properties ?? {},
    };
  });
}

export async function initMap(rootEl: HTMLElement): Promise<void> {
  let { width, height } = measureRoot(rootEl);

  const svg = d3
    .select(rootEl)
    .append("svg")
    .attr("viewBox", `0 0 ${width} ${height}`)
    .attr("preserveAspectRatio", "xMidYMid meet")
    .attr("role", "img")
    .attr("aria-label", "哲学家活动地点世界地图");

  const statusEl = document.createElement("div");
  statusEl.className = "map-status";
  statusEl.setAttribute("role", "status");
  statusEl.setAttribute("aria-live", "polite");
  statusEl.hidden = true;
  const statusText = document.createElement("span");
  const retryBtn = document.createElement("button");
  retryBtn.type = "button";
  retryBtn.className = "map-retry";
  retryBtn.textContent = "重试";
  retryBtn.hidden = true;
  statusEl.append(statusText, retryBtn);
  rootEl.append(statusEl);

  const ocean = svg.append("rect").attr("class", "ocean");

  const projection = d3.geoNaturalEarth1();
  const path = d3.geoPath(projection);

  const mainGroup = svg.append("g").attr("class", "main-group");

  const graticule = d3.geoGraticule().step([20, 20]);
  const graticulePath = mainGroup
    .append("path")
    .attr("class", "graticule")
    .datum(graticule());

  const landWrap = mainGroup.append("g").attr("class", "land-wrap");
  const landGroups: Record<
    LandLayer,
    d3.Selection<SVGGElement, unknown, null, undefined>
  > = {
    A: landWrap
      .append("g")
      .attr("id", "land-layer-A")
      .attr("class", "land-group land-a")
      .style("opacity", 0),
    B: landWrap
      .append("g")
      .attr("id", "land-layer-B")
      .attr("class", "land-group land-b")
      .style("opacity", 0),
  };
  const loadedLand: Record<LandLayer, unknown[] | null> = { A: null, B: null };
  let activeLand: LandLayer = "A";

  mainGroup.append("g").attr("class", "lineage-group");
  const dotsGroup = mainGroup.append("g").attr("class", "dots-group");
  const hitGroup = mainGroup.append("g").attr("class", "hit-group");
  const labelsGroup = mainGroup.append("g").attr("class", "labels-group");
  const cityBadgeGroup = labelsGroup.append("g").attr("class", "city-badge-group");
  const leaderGroup = mainGroup
    .insert("g", ".labels-group")
    .attr("class", "label-leaders");
  const lensSourceGroup = mainGroup
    .append("g")
    .attr("class", "lens-source-group");
  const lensDefs = svg.append("defs").attr("class", "lens-defs");
  const lensLayer = svg.append("g").attr("class", "lens-layer");
  const leaderElements = new Map<string, SVGLineElement>();

  let currentZoom = 1;
  let currentTransform = d3.zoomIdentity;
  let zoom!: d3.ZoomBehavior<SVGSVGElement, unknown>;
  let labelsExpanded = false;
  let lastLabelZoomBucket = 1;
  let lensSignature = "";
  const resetViewBtn = document.getElementById(
    "reset-view",
  ) as HTMLButtonElement | null;
  const eraNameEl = document.getElementById("map-era-name");

  const LABEL_EXPAND_ZOOM = 2.2;

  const dots = () =>
    dotsGroup.selectAll<SVGCircleElement, Datum>("circle.philosopher");
  const hits = () =>
    hitGroup.selectAll<SVGCircleElement, Datum>("circle.philosopher-hit");
  const labels = () =>
    labelsGroup.selectAll<SVGTextElement, Datum>("text.philosopher-label");
  const cityBadges = () =>
    cityBadgeGroup.selectAll<SVGTextElement, CityGroup>("text.city-badge");

  function applyVisualScale(): void {
    const k = currentZoom;
    const labelSize = width < 640 ? 11.5 : 11;
    labels()
      .style("font-size", `${labelSize / k}px`)
      .style("stroke-width", `${3 / k}`);
    cityBadges()
      .style("font-size", `${12 / k}px`)
      .style("stroke-width", `${4 / k}`);
    dots()
      .attr("r", (d) => radiusFor(d) / k)
      .attr("stroke-width", 0.6 / k);
    hits().attr("r", () => (width < 640 ? 18 : 12) / k);
    graticulePath.attr("stroke-width", 0.3 / k);
    landWrap
      .selectAll<SVGPathElement, unknown>("path.land")
      .attr("stroke-width", 0.5 / k);
  }

  function layoutMarkers(): void {
    const positioned: Datum[] = philosophers
      .map((p) => {
        const xy = projection([p.location.lng, p.location.lat]);
        if (!xy) return null;
        return {
          ...p,
          _x: xy[0],
          _y: xy[1],
          _anchorX: xy[0],
          _anchorY: xy[1],
          _cityKey: `${p.location.zh}|${p.location.en}`,
        } as Datum;
      })
      .filter((p): p is Datum => p !== null);

    const dotJoin = dotsGroup
      .selectAll<SVGCircleElement, Datum>("circle.philosopher")
      .data(positioned, (d) => d.id);
    dotJoin.exit().remove();
    const dotEnter = dotJoin
      .enter()
      .append("circle")
      .attr("class", "philosopher")
      .attr("data-id", (d) => d.id)
      .attr("fill", colorFor)
      .attr("stroke", "#1f1a14")
      .attr("opacity", 0);
    dotEnter
      .merge(dotJoin)
      .attr("cx", (d) => d._x)
      .attr("cy", (d) => d._y)
      .on("mouseenter", function (event: MouseEvent, d) {
        store.set({ hoveredId: d.id });
        d3.select(this).raise();
        window.dispatchEvent(
          new CustomEvent("philosopher:hover", {
            detail: { id: d.id, x: event.clientX, y: event.clientY },
          }),
        );
      })
      .on("mousemove", function (event: MouseEvent, d) {
        window.dispatchEvent(
          new CustomEvent("philosopher:hover", {
            detail: { id: d.id, x: event.clientX, y: event.clientY },
          }),
        );
      })
      .on("mouseleave", function () {
        store.set({ hoveredId: null });
        window.dispatchEvent(new CustomEvent("philosopher:unhover"));
      })
      .on("click", function (event: MouseEvent, d) {
        event.stopPropagation();
        const current = store.get("selectedId");
        store.set({ selectedId: current === d.id ? null : d.id });
      });

    const hitJoin = hitGroup
      .selectAll<SVGCircleElement, Datum>("circle.philosopher-hit")
      .data(positioned, (d) => d.id);
    hitJoin.exit().remove();
    hitJoin
      .enter()
      .append("circle")
      .attr("class", "philosopher-hit")
      .attr("data-id", (d) => d.id)
      .attr("fill", "transparent")
      .merge(hitJoin)
      .attr("cx", (d) => d._x)
      .attr("cy", (d) => d._y)
      .on("mouseenter", function (event: MouseEvent, d) {
        store.set({ hoveredId: d.id });
        window.dispatchEvent(
          new CustomEvent("philosopher:hover", {
            detail: { id: d.id, x: event.clientX, y: event.clientY },
          }),
        );
      })
      .on("mousemove", function (event: MouseEvent, d) {
        window.dispatchEvent(
          new CustomEvent("philosopher:hover", {
            detail: { id: d.id, x: event.clientX, y: event.clientY },
          }),
        );
      })
      .on("mouseleave", function () {
        store.set({ hoveredId: null });
        window.dispatchEvent(new CustomEvent("philosopher:unhover"));
      })
      .on("click", function (event: MouseEvent, d) {
        event.stopPropagation();
        const current = store.get("selectedId");
        store.set({ selectedId: current === d.id ? null : d.id });
      });

    const labelJoin = labelsGroup
      .selectAll<SVGTextElement, Datum>("text.philosopher-label")
      .data(positioned, (d) => d.id);
    labelJoin.exit().remove();
    const labelEnter = labelJoin
      .enter()
      .append("text")
      .attr("class", "philosopher-label")
      .attr("text-anchor", "middle");
    labelEnter
      .merge(labelJoin)
      .attr("x", (d) => d._x)
      .attr("data-id", (d) => d.id)
      .text((d) => (store.get("nameLang") === "en" ? d.name_en : d.name_zh))
      .on("click", function (event: MouseEvent, d) {
        event.stopPropagation();
        const current = store.get("selectedId");
        store.set({ selectedId: current === d.id ? null : d.id });
      });

    applyVisualScale();
  }

  function syncResetButton(): void {
    if (!resetViewBtn) return;
    const moved =
      Math.abs(currentZoom - 1) > 0.01 ||
      Math.abs(currentTransform.x) > 0.5 ||
      Math.abs(currentTransform.y) > 0.5;
    resetViewBtn.hidden = !moved;
  }

  function updateViewport(
    nextWidth: number,
    nextHeight: number,
    preserveCamera: boolean,
  ): void {
    if (nextWidth <= 0 || nextHeight <= 0) return;

    const oldWidth = width;
    const oldHeight = height;
    const oldTransform = currentTransform;
    const isTransformed =
      Math.abs(oldTransform.k - 1) > 0.001 ||
      Math.abs(oldTransform.x) > 0.5 ||
      Math.abs(oldTransform.y) > 0.5;
    const oldCenter =
      preserveCamera && isTransformed
        ? projection.invert!([
            (oldWidth / 2 - oldTransform.x) / oldTransform.k,
            (oldHeight / 2 - oldTransform.y) / oldTransform.k,
          ])
        : null;

    width = nextWidth;
    height = nextHeight;
    svg.attr("viewBox", `0 0 ${width} ${height}`);
    ocean.attr("width", width).attr("height", height);

    const pad = width < 640 ? 12 : 24;
    projection.fitExtent(
      [
        [pad, pad],
        [Math.max(pad + 1, width - pad), Math.max(pad + 1, height - pad)],
      ],
      { type: "Sphere" } as never,
    );

    graticulePath.datum(graticule()).attr("d", path as never);
    (["A", "B"] as const).forEach((layer) => {
      if (!loadedLand[layer]) return;
      landGroups[layer]
        .selectAll<SVGPathElement, unknown>("path.land")
        .attr("d", path as never);
    });

    layoutMarkers();
    window.dispatchEvent(new CustomEvent("map:layout"));
    zoom.extent([
      [0, 0],
      [width, height],
    ]);

    if (!preserveCamera || !isTransformed || !oldCenter) {
      currentTransform = d3.zoomIdentity;
      currentZoom = 1;
      mainGroup.attr("transform", null);
      svg.property("__zoom", d3.zoomIdentity);
      applyVisualScale();
      syncResetButton();
      return;
    }

    const centerXY = projection(oldCenter);
    if (!centerXY) {
      currentTransform = d3.zoomIdentity;
      currentZoom = 1;
      mainGroup.attr("transform", null);
      svg.property("__zoom", d3.zoomIdentity);
      applyVisualScale();
      syncResetButton();
      return;
    }

    const k = oldTransform.k;
    const nextTransform = d3.zoomIdentity
      .translate(width / 2 - centerXY[0] * k, height / 2 - centerXY[1] * k)
      .scale(k);
    svg.call(zoom.transform as never, nextTransform);
  }

  function setStatus(message: string | null, showRetry = false): void {
    if (message === null) {
      statusEl.hidden = true;
      statusEl.classList.remove("is-error");
      return;
    }
    statusText.textContent = message;
    retryBtn.hidden = !showRetry;
    statusEl.hidden = false;
    statusEl.classList.toggle("is-error", showRetry);
  }

  function renderLand(layer: LandLayer, features: unknown[]): void {
    loadedLand[layer] = features;
    landGroups[layer]
      .selectAll<SVGPathElement, unknown>("path.land")
      .data(features)
      .join("path")
      .attr("class", "land")
      .attr("d", path as never)
      .attr("stroke-width", 0.5 / currentZoom);
  }

  function showLand(layer: LandLayer, immediate: boolean): void {
    const incoming = landGroups[layer];
    const outgoing = landGroups[layer === "A" ? "B" : "A"];
    if (immediate) {
      incoming.interrupt().style("opacity", 1);
      outgoing.interrupt().style("opacity", 0);
    } else {
      incoming.interrupt().transition().duration(450).style("opacity", 1);
      outgoing.interrupt().transition().duration(450).style("opacity", 0);
    }
    activeLand = layer;
    window.dispatchEvent(new CustomEvent("map:layout"));
  }

  let currentEraId: string | null = null;
  let desiredEra: Era | null = null;
  let switchChain: Promise<void> = Promise.resolve();
  let lastFailedEra: Era | null = null;

  async function performEraSwitch(era: Era): Promise<void> {
    if (desiredEra?.id !== era.id || era.id === currentEraId) return;

    try {
      const data = await loadBasemap(era.basemap);
      // A newer year superseded this request while it was downloading.
      if (desiredEra?.id !== era.id) return;

      const features = featuresFrom(data);
      const incomingLayer: LandLayer = activeLand === "A" ? "B" : "A";
      renderLand(incomingLayer, features);

      if (desiredEra?.id !== era.id) return;
      showLand(incomingLayer, currentEraId === null);
      currentEraId = era.id;
      lastFailedEra = null;
      setStatus(null);
      renderLabels();
    } catch (error) {
      console.error("[map] failed to render era", era.id, error);
      if (desiredEra?.id === era.id && currentEraId === null) {
        lastFailedEra = era;
        setStatus("地图加载失败，请检查网络后重试", true);
      }
    }
  }

  function requestEra(era: Era): Promise<void> {
    desiredEra = era;
    if (currentEraId === null && !statusEl.classList.contains("is-error")) {
      setStatus("正在加载地图…");
    }

    const request = switchChain.then(async () => {
      if (desiredEra?.id !== era.id) return;
      await performEraSwitch(era);
    });
    switchChain = request.catch(() => undefined);
    return request;
  }

  retryBtn.addEventListener("click", () => {
    if (!lastFailedEra) return;
    setStatus("正在重新加载地图…");
    void requestEra(lastFailedEra);
  });

  function leaderFor(key: string): d3.Selection<SVGLineElement, unknown, null, undefined> {
    let line = leaderElements.get(key);
    if (!line) {
      line = leaderGroup
        .append("line")
        .attr("class", "label-leader")
        .attr("data-key", key)
        .node() as SVGLineElement;
      leaderElements.set(key, line);
    }
    return d3.select(line);
  }

  function labelPlacements(
    anchorX: number,
    anchorY: number,
    labelWidth: number,
    labelHeight: number,
    anchorRadius: number,
    baselineOffset: number,
  ): LabelPlacement[] {
    const gap = 6;
    const out: LabelPlacement[] = [];
    const lineY = (top: number): number => top + baselineOffset;

    const add = (
      left: number,
      top: number,
      side: LabelSide,
      anchor: LabelPlacement["anchor"],
    ): void => {
      const x = anchor === "middle" ? left + labelWidth / 2 : anchor === "end" ? left + labelWidth : left;
      out.push({
        x,
        y: lineY(top),
        anchor,
        side,
        box: {
          left,
          top,
          right: left + labelWidth,
          bottom: top + labelHeight,
          width: labelWidth,
          height: labelHeight,
        },
      });
    };

    add(anchorX - labelWidth / 2, anchorY - anchorRadius - gap - labelHeight, "top", "middle");
    add(anchorX - labelWidth / 2, anchorY + anchorRadius + gap, "bottom", "middle");
    add(anchorX + anchorRadius + gap, anchorY - labelHeight / 2, "right", "start");
    add(anchorX - anchorRadius - gap - labelWidth, anchorY - labelHeight / 2, "left", "end");

    for (let i = 1; i <= 6; i++) {
      const dy = i * (labelHeight + 3);
      add(anchorX + anchorRadius + gap, anchorY - labelHeight / 2 + dy, "right", "start");
      add(anchorX + anchorRadius + gap, anchorY - labelHeight / 2 - dy, "right", "start");
      add(anchorX - anchorRadius - gap - labelWidth, anchorY - labelHeight / 2 + dy, "left", "end");
      add(anchorX - anchorRadius - gap - labelWidth, anchorY - labelHeight / 2 - dy, "left", "end");

      const dx = i * Math.min(labelWidth + 5, 90);
      add(anchorX - labelWidth / 2 + dx, anchorY - anchorRadius - gap - labelHeight, "top", "middle");
      add(anchorX - labelWidth / 2 - dx, anchorY - anchorRadius - gap - labelHeight, "top", "middle");
      add(anchorX - labelWidth / 2 + dx, anchorY + anchorRadius + gap, "bottom", "middle");
      add(anchorX - labelWidth / 2 - dx, anchorY + anchorRadius + gap, "bottom", "middle");
    }

    const halfExtent = Math.max(labelWidth, labelHeight) / 2;
    for (let ring = 0; ring < 7; ring++) {
      const distance = anchorRadius + 12 + halfExtent + ring * 16;
      for (let step = 0; step < 16; step++) {
        const angle = (step / 16) * Math.PI * 2 - Math.PI / 2;
        const centerX = anchorX + Math.cos(angle) * distance;
        const centerY = anchorY + Math.sin(angle) * distance;
        const side: LabelSide =
          Math.abs(Math.cos(angle)) >= Math.abs(Math.sin(angle))
            ? Math.cos(angle) >= 0
              ? "right"
              : "left"
            : Math.sin(angle) >= 0
              ? "bottom"
              : "top";
        add(centerX - labelWidth / 2, centerY - labelHeight / 2, side, "middle");
      }
    }

    return out;
  }

  function renderLenses(groups: CityGroup[], lang: "zh" | "en"): void {
    const signature = [
      width,
      height,
      currentZoom.toFixed(2),
      Math.round(currentTransform.x),
      Math.round(currentTransform.y),
      lang,
      activeLand,
      groups
        .map(
          (group) =>
            `${group.key}:${group.members.map((member) => member.id).join(",")}`,
        )
        .join("|"),
    ].join("~");
    if (signature === lensSignature) return;
    lensSignature = signature;

    lensLayer.selectAll("g.map-lens, line.lens-connector").remove();
    lensSourceGroup.selectAll("*").remove();
    lensDefs.selectAll("*").remove();
    if (groups.length === 0) return;

    const mobile = width < 700;
    const lensW = mobile
      ? Math.max(240, Math.min(width - 24, 360))
      : Math.min(360, Math.max(286, width * 0.27));
    const lensH = mobile
      ? Math.max(180, Math.min(230, height * 0.42))
      : Math.min(260, Math.max(204, height * 0.3));
    const margin = mobile ? 12 : 24;
    const svgRect = svg.node()?.getBoundingClientRect();
    const controlBoxes: LabelBox[] = [];
    if (svgRect) {
      for (const selector of [
        ".map-tools",
        ".map-era",
        ".map-legend",
        ".cinematic-caption.visible",
        ".trail-panel:not([hidden])",
        "#sidebar:not(.collapsed)",
      ]) {
        const el = document.querySelector<HTMLElement>(selector);
        if (!el || el.getBoundingClientRect().width === 0) continue;
        const r = el.getBoundingClientRect();
        controlBoxes.push({
          left: r.left - svgRect.left,
          top: r.top - svgRect.top,
          right: r.right - svgRect.left,
          bottom: r.bottom - svgRect.top,
          width: r.width,
          height: r.height,
        });
      }
    }

    const intersects = (a: LabelBox, b: LabelBox): boolean =>
      a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

    const placedBoxes: LabelBox[] = [];
    const placeLens = (
      group: CityGroup,
    ): { x: number; y: number; sourceX: number; sourceY: number } => {
      const sourceX = group.anchorX * currentZoom + currentTransform.x;
      const sourceY = group.anchorY * currentZoom + currentTransform.y;
      const baseX = Math.max(
        8,
        Math.min(width - lensW - 8, sourceX - lensW / 2),
      );
      const baseY = Math.max(
        8,
        Math.min(height - lensH - 8, sourceY - lensH / 2),
      );
      const candidates = [
        { x: baseX, y: baseY },
        { x: baseX, y: baseY - lensH * 0.58 },
        { x: baseX, y: baseY + lensH * 0.58 },
        { x: baseX - lensW * 0.58, y: baseY },
        { x: baseX + lensW * 0.58, y: baseY },
        { x: margin, y: margin + 44 },
        { x: width - margin - lensW, y: margin + 44 },
      ];
      let fallback = candidates[0];
      let fallbackScore = Number.POSITIVE_INFINITY;
      for (const candidate of candidates) {
        const left = Math.max(
          8,
          Math.min(width - lensW - 8, candidate.x),
        );
        const top = Math.max(
          8,
          Math.min(height - lensH - 8, candidate.y),
        );
        const box: LabelBox = {
          left,
          top,
          right: left + lensW,
          bottom: top + lensH,
          width: lensW,
          height: lensH,
        };
        if (box.left < 6 || box.top < 6 || box.right > width - 6 || box.bottom > height - 6) {
          continue;
        }
        const score =
          Math.hypot(box.left + lensW / 2 - sourceX, box.top + lensH / 2 - sourceY) +
          (controlBoxes.some((other) => intersects(box, other)) ? 10_000 : 0) +
          (placedBoxes.some((other) => intersects(box, other)) ? 20_000 : 0);
        if (score < fallbackScore) {
          fallback = { x: box.left, y: box.top };
          fallbackScore = score;
        }
        if (
          controlBoxes.some((other) => intersects(box, other)) ||
          placedBoxes.some((other) => intersects(box, other))
        ) {
          continue;
        }
        placedBoxes.push(box);
        return { x: box.left, y: box.top, sourceX, sourceY };
      }
      const x = fallback.x;
      const y = fallback.y;
      placedBoxes.push({
        left: x,
        top: y,
        right: x + lensW,
        bottom: y + lensH,
        width: lensW,
        height: lensH,
      });
      return { x, y, sourceX, sourceY };
    };

    groups.forEach((group, index) => {
      const { x, y, sourceX, sourceY } = placeLens(group);

      const clipId = `lens-clip-${index}`;
      const clip = lensDefs.append("clipPath").attr("id", clipId);
      clip
        .append("rect")
        .attr("x", 8)
        .attr("y", 42)
        .attr("width", lensW - 16)
        .attr("height", lensH - 50)
        .attr("rx", 6);

      const lensCenterDistance = Math.hypot(
        x + lensW / 2 - sourceX,
        y + lensH / 2 - sourceY,
      );
      if (lensCenterDistance > 18) {
        const lensCornerX = sourceX > x + lensW / 2 ? x : x + lensW;
        const lensCornerY = sourceY > y + lensH / 2 ? y + 24 : y + lensH;
        lensLayer
          .append("line")
          .attr("class", "lens-connector")
          .attr("x1", sourceX)
          .attr("y1", sourceY)
          .attr("x2", lensCornerX)
          .attr("y2", lensCornerY);

        const sourceRadius = Math.max(9, 15 / currentZoom);
        lensSourceGroup
          .append("rect")
          .attr("class", "lens-source")
          .attr("x", group.anchorX - sourceRadius)
          .attr("y", group.anchorY - sourceRadius)
          .attr("width", sourceRadius * 2)
          .attr("height", sourceRadius * 2)
          .attr("rx", 3);
      }

      const lens = lensLayer
        .append("g")
        .attr("class", "map-lens")
        .attr("transform", `translate(${x},${y})`);
      lens
        .append("rect")
        .attr("class", "lens-frame")
        .attr("width", lensW)
        .attr("height", lensH)
        .attr("rx", 10);
      lens
        .append("text")
        .attr("class", "lens-title")
        .attr("x", 14)
        .attr("y", 22)
        .text(
          `${lang === "en" ? group.nameEn : group.nameZh} · ${group.members.length}`,
        );
      lens
        .append("text")
        .attr("class", "lens-subtitle")
        .attr("x", 14)
        .attr("y", 36)
        .text(
          lang === "en"
              ? "In-place magnification · click a name"
              : "原地放大密集区 · 点击姓名查看",
        );

      const content = lens.append("g").attr("clip-path", `url(#${clipId})`);
      content
        .append("rect")
        .attr("class", "lens-ocean")
        .attr("x", 0)
        .attr("y", 42)
        .attr("width", lensW)
        .attr("height", lensH - 42);

      const cx = lensW / 2;
      const cy = 42 + (lensH - 42) / 2;
      const mapZoom = mobile ? 8 : 10;
      content
        .append("g")
        .attr("class", "lens-map")
        .append("use")
        .attr("href", `#land-layer-${activeLand}`)
        .attr("fill", "var(--land)")
        .attr("stroke", "var(--land-stroke)")
        .attr(
          "transform",
          `translate(${cx - group.anchorX * mapZoom},${cy - group.anchorY * mapZoom}) scale(${mapZoom})`,
        );

      const maxRadius = Math.max(
        28,
        Math.min((lensW - 86) / 2, (lensH - 88) / 2),
      );
      const innerCount = group.members.length <= 8 ? group.members.length : 8;
      const outerCount = group.members.length - innerCount;
      const innerRadius = outerCount > 0 ? maxRadius * 0.56 : maxRadius * 0.78;
      const outerRadius = maxRadius;
      content
        .append("circle")
        .attr("class", "lens-ring")
        .attr("cx", cx)
        .attr("cy", cy)
        .attr("r", innerRadius);
      if (outerCount > 0) {
        content
          .append("circle")
          .attr("class", "lens-ring")
          .attr("cx", cx)
          .attr("cy", cy)
          .attr("r", outerRadius);
      }
      content
        .append("circle")
        .attr("class", "lens-center-dot")
        .attr("cx", cx)
        .attr("cy", cy)
        .attr("r", 2.5);

      const lensLeader = content.append("g").attr("class", "lens-leaders");
      const dotData = group.members.map((member, memberIndex) => {
        const onOuter = memberIndex >= innerCount;
        const ringIndex = onOuter ? memberIndex - innerCount : memberIndex;
        const ringCount = onOuter ? outerCount : innerCount;
        const angle =
          -Math.PI / 2 +
          (ringIndex / Math.max(1, ringCount)) * Math.PI * 2 +
          (onOuter ? Math.PI / Math.max(8, ringCount) : 0);
        const radius = onOuter ? outerRadius : innerRadius;
        return {
          member,
          x: cx + Math.cos(angle) * radius,
          y: cy + Math.sin(angle) * radius,
          angle,
          radius: radiusFor(member) * 0.95,
        };
      });

      const dotBoxes: LabelBox[] = [];
      const personLayer = content.append("g").attr("class", "lens-people");
      for (const item of dotData) {
        const person = personLayer.append("g").attr("class", "lens-person");
        person
          .append("circle")
          .attr("class", "lens-dot")
          .attr("cx", item.x)
          .attr("cy", item.y)
          .attr("r", item.radius)
          .attr("fill", colorFor(item.member));
        person
          .append("circle")
          .attr("class", "lens-hit")
          .attr("cx", item.x)
          .attr("cy", item.y)
          .attr("r", 10)
          .attr("fill", "transparent");
        person
          .on("mouseenter", (event: MouseEvent) => {
            store.set({ hoveredId: item.member.id });
            window.dispatchEvent(
              new CustomEvent("philosopher:hover", {
                detail: { id: item.member.id, x: event.clientX, y: event.clientY },
              }),
            );
          })
          .on("mousemove", (event: MouseEvent) => {
            window.dispatchEvent(
              new CustomEvent("philosopher:hover", {
                detail: { id: item.member.id, x: event.clientX, y: event.clientY },
              }),
            );
          })
          .on("mouseleave", () => {
            store.set({ hoveredId: null });
            window.dispatchEvent(new CustomEvent("philosopher:unhover"));
          })
          .on("click", (event: MouseEvent) => {
            event.stopPropagation();
            const current = store.get("selectedId");
            store.set({
              selectedId:
                current === item.member.id ? null : item.member.id,
            });
          });
        dotBoxes.push({
          left: item.x - item.radius - 3,
          top: item.y - item.radius - 3,
          right: item.x + item.radius + 3,
          bottom: item.y + item.radius + 3,
          width: (item.radius + 3) * 2,
          height: (item.radius + 3) * 2,
        });
      }

      const bounds: LabelBox = {
        left: 9,
        top: 46,
        right: lensW - 9,
        bottom: lensH - 9,
        width: lensW - 18,
        height: lensH - 55,
      };
      const occupied: LabelBox[] = [];
      const labelLayer = content.append("g").attr("class", "lens-labels");
      for (const item of dotData) {
        const name =
          lang === "en" ? item.member.name_en : item.member.name_zh;
        const element = labelLayer
          .append("text")
          .attr("class", "lens-label")
          .attr("text-anchor", "middle")
          .text(name);
        const node = element.node() as SVGTextElement;
        const measured = node.getComputedTextLength();
        const box = node.getBBox();
        const labelWidth = Math.max(9, measured || name.length * 11);
        const labelHeight = Math.max(12, box.height || 12);

        let best:
          | {
              x: number;
              y: number;
              anchor: "start" | "middle" | "end";
              box: LabelBox;
              score: number;
            }
          | null = null;
        for (const distance of [11, 18, 26, 36, 48, 62, 78]) {
          for (const angleOffset of [0, 12, -12, 24, -24, 36, -36, 48, -48]) {
            const angle = item.angle + (angleOffset * Math.PI) / 180;
            const targetX = item.x + Math.cos(angle) * distance;
            const targetY = item.y + Math.sin(angle) * distance;
            const anchor =
              Math.cos(angle) > 0.35
                ? "start"
                : Math.cos(angle) < -0.35
                  ? "end"
                  : "middle";
            const left =
              anchor === "start"
                ? targetX
                : anchor === "end"
                  ? targetX - labelWidth
                  : targetX - labelWidth / 2;
            const top = targetY - labelHeight / 2;
            const candidateBox: LabelBox = {
              left,
              top,
              right: left + labelWidth,
              bottom: top + labelHeight,
              width: labelWidth,
              height: labelHeight,
            };
            if (
              candidateBox.left < bounds.left ||
              candidateBox.right > bounds.right ||
              candidateBox.top < bounds.top ||
              candidateBox.bottom > bounds.bottom
            ) {
              continue;
            }
            const collisions =
              occupied.filter((other) => intersects(candidateBox, other)).length +
              dotBoxes.filter((other) => intersects(candidateBox, other)).length;
            const score =
              collisions * 1000 + distance + Math.abs(angleOffset) * 0.1;
            if (!best || score < best.score) {
              best = {
                x: targetX,
                y: targetY,
                anchor,
                box: candidateBox,
                score,
              };
            }
          }
        }
        if (!best) {
          const left = Math.max(
            bounds.left,
            Math.min(bounds.right - labelWidth, item.x - labelWidth / 2),
          );
          const top = Math.max(
            bounds.top,
            Math.min(bounds.bottom - labelHeight, item.y - labelHeight / 2),
          );
          best = {
            x: left + labelWidth / 2,
            y: top + labelHeight / 2,
            anchor: "middle",
            box: {
              left,
              top,
              right: left + labelWidth,
              bottom: top + labelHeight,
              width: labelWidth,
              height: labelHeight,
            },
            score: Number.POSITIVE_INFINITY,
          };
        }

        element
          .attr("x", best.x)
          .attr("y", best.y + labelHeight * 0.32)
          .attr("text-anchor", best.anchor)
          .on("click", (event: MouseEvent) => {
            event.stopPropagation();
            const current = store.get("selectedId");
            store.set({
              selectedId:
                current === item.member.id ? null : item.member.id,
            });
          });
        occupied.push(best.box);

        const endX = Math.max(
          best.box.left,
          Math.min(item.x, best.box.right),
        );
        const endY = Math.max(
          best.box.top,
          Math.min(item.y, best.box.bottom),
        );
        const dx = endX - item.x;
        const dy = endY - item.y;
        const length = Math.max(1, Math.hypot(dx, dy));
        if (length > item.radius + 5) {
          lensLeader
            .append("line")
            .attr("class", "lens-leader")
            .attr("x1", item.x + (dx / length) * item.radius)
            .attr("y1", item.y + (dy / length) * item.radius)
            .attr("x2", endX)
            .attr("y2", endY);
        }
      }
    });
  }

  function renderLabels(): void {
    const year = store.get("year");
    const hoveredId = store.get("hoveredId");
    const selectedId = store.get("selectedId");
    const spotlightId = store.get("spotlightId");
    const query = store.get("searchQuery").trim().toLowerCase();
    const schoolFilter = store.get("schoolFilter");
    const showAll = store.get("showAllPhilosophers");
    const lang = store.get("nameLang");
    const expanded = currentZoom >= LABEL_EXPAND_ZOOM;
    labelsExpanded = expanded;
    lastLabelZoomBucket = Math.max(1, Math.floor(currentZoom));

    const activePeople: Datum[] = [];
    const personState = new Map<
      string,
      { active: boolean; effectiveProx: number; force: boolean }
    >();

    labels().each(function (d) {
      const prox = lifespanProximity(d, year);
      const effectiveProx = showAll ? 1 : prox;
      const matchesQuery =
        !query ||
        d.name_zh.toLowerCase().includes(query) ||
        d.name_en.toLowerCase().includes(query) ||
        d.id.includes(query);
      const matchesSchool = !schoolFilter || d.schools.includes(schoolFilter);
      const visible = matchesQuery && matchesSchool;
      const force =
        visible &&
        (d.id === hoveredId || d.id === selectedId || d.id === spotlightId);
      const active = visible && (force || effectiveProx >= 0.5);

      personState.set(d.id, { active, effectiveProx, force });
      if (active) activePeople.push(d);

      d3.select(this)
        .text(lang === "en" ? d.name_en : d.name_zh)
        .classed("spotlight", d.id === spotlightId)
        .attr("text-anchor", "middle");
    });

    const cityGroups = new Map<string, Datum[]>();
    for (const member of activePeople) {
      if (!cityGroups.has(member._cityKey)) cityGroups.set(member._cityKey, []);
      cityGroups.get(member._cityKey)!.push(member);
    }
    const denseGroups: CityGroup[] = showAll
      ? []
      : [...cityGroups.values()]
          .filter((members) => members.length >= 4)
          .sort((a, b) => b.length - a.length)
          .slice(0, 2)
          .map((members) => {
            const sorted = members
              .slice()
              .sort((a, b) => a.influence_tier - b.influence_tier || a.birth - b.birth);
            const first = sorted[0];
            return {
              key: first._cityKey,
              nameZh: first.location.zh,
              nameEn: first.location.en,
              anchorX: first._anchorX,
              anchorY: first._anchorY,
              members: sorted,
            };
          });
    // Keep the magnifier local to one area. Nearby dense cities (Paris and
    // London in the late 19th century) share one frame instead of stacking two
    // cards that cover each other. Distant groups keep ordinary labels.
    let lensGroups: CityGroup[] = [];
    if (denseGroups.length > 0) {
      const primary = denseGroups[0];
      const merged = denseGroups.slice(1).filter((group) => {
        const dx = (group.anchorX - primary.anchorX) * currentZoom;
        const dy = (group.anchorY - primary.anchorY) * currentZoom;
        return Math.hypot(dx, dy) <= 360;
      });
      if (merged.length > 0) {
        const areaGroups = [primary, ...merged];
        const members = areaGroups
          .flatMap((group) => group.members)
          .sort(
            (a, b) =>
              a.influence_tier - b.influence_tier || a.birth - b.birth,
          );
        lensGroups = [
          {
            key: areaGroups.map((group) => group.key).join("|"),
            nameZh: areaGroups.map((group) => group.nameZh).join(" / "),
            nameEn: areaGroups.map((group) => group.nameEn).join(" / "),
            anchorX:
              areaGroups.reduce((total, group) => total + group.anchorX, 0) /
              areaGroups.length,
            anchorY:
              areaGroups.reduce((total, group) => total + group.anchorY, 0) /
              areaGroups.length,
            members,
          },
        ];
      } else {
        lensGroups = [primary];
      }
    }
    const denseIds = new Set(
      lensGroups.flatMap((group) => group.members.map((member) => member.id)),
    );

    const badgeJoin = cityBadges().data(denseGroups, (d) => d.key);
    badgeJoin.exit().remove();
    const badgeEnter = badgeJoin
      .enter()
      .append("text")
      .attr("class", "city-badge")
      .attr("text-anchor", "middle");
    badgeEnter
      .merge(badgeJoin)
      .attr("x", (d) => d.anchorX)
      .attr("y", (d) => d.anchorY - 11 / currentZoom)
      .text((d) =>
        `${lang === "en" ? d.nameEn : d.nameZh} ×${d.members.length}`,
      )
      .on("click", (event, d) => {
        event.stopPropagation();
        window.dispatchEvent(
          new CustomEvent("camera:target", {
            detail: {
              lng: d.members[0].location.lng,
              lat: d.members[0].location.lat,
              scale: Math.max(4, currentZoom * 2.2),
              durationMs: 650,
            },
          }),
        );
      });

    const candidates: LabelCandidate[] = [];
    labels().each(function (d) {
      const state = personState.get(d.id);
      // Dense cities use a magnifier for their full roll-call, but a person
      // explicitly spotlighted by a trail still needs a name at their dot.
      if (!state?.active || (denseIds.has(d.id) && !state.force)) return;

      candidates.push({
        element: this,
        force: state.force,
        anchorX: d._x,
        anchorY: d._y,
        radius: radiusFor(d),
        key: `p:${d.id}`,
        priority: state.force
          ? 10_000
          : 100 - d.influence_tier * 10 + state.effectiveProx * 5,
      });
    });

    candidates.sort((a, b) => b.priority - a.priority);
    const maxLabels = showAll
      ? width < 640
        ? 9
        : width < 1000
          ? 14
          : 20
      : Number.POSITIVE_INFINITY;
    const occupied: LabelBox[] = [];
    const svgRect = svg.node()?.getBoundingClientRect();
    const obstacles: LabelBox[] = [];
    const controlObstacles: LabelBox[] = [];

    if (svgRect) {
      for (const selector of [
        ".map-tools",
        ".map-era",
        ".map-legend",
        ".trail-panel:not([hidden])",
        "#sidebar:not(.collapsed)",
      ]) {
        const el = document.querySelector<HTMLElement>(selector);
        if (!el || el.getBoundingClientRect().width === 0) continue;
        const r = el.getBoundingClientRect();
        const box = {
          left: r.left - svgRect.left,
          top: r.top - svgRect.top,
          right: r.right - svgRect.left,
          bottom: r.bottom - svgRect.top,
          width: r.width,
          height: r.height,
        };
        obstacles.push(box);
        controlObstacles.push(box);
      }

      // Keep labels off every visible dot, not just other labels. Dense city
      // rings otherwise look like a card draped over the highlighted people.
      dots().each(function (d) {
        if (!personState.get(d.id)?.active) return;
        const x = d._x * currentZoom + currentTransform.x;
        const y = d._y * currentZoom + currentTransform.y;
        const radius = radiusFor(d) + 3;
        obstacles.push({
          left: x - radius,
          top: y - radius,
          right: x + radius,
          bottom: y + radius,
          width: radius * 2,
          height: radius * 2,
        });
      });
    }

    for (const group of denseGroups) {
      const screenX = group.anchorX * currentZoom + currentTransform.x;
      const screenY = group.anchorY * currentZoom + currentTransform.y;
      const labelWidth =
        ((lang === "en" ? group.nameEn.length : group.nameZh.length) + 3) *
        (lang === "en" ? 7 : 12);
      // A dense-city badge is an annotation, not a UI control. Treat it as a
      // soft obstacle so nearby people still get a label (with a leader line)
      // instead of disappearing because their anchor happens to sit under it.
      obstacles.push({
        left: screenX - labelWidth / 2,
        top: screenY - 26,
        right: screenX + labelWidth / 2,
        bottom: screenY - 4,
        width: labelWidth,
        height: 22,
      });
    }

    const leaderSize = width < 640 ? 11.5 : 11;
    const lineHeight = leaderSize * 1.28;
    let shown = 0;
    leaderGroup.selectAll("line.label-leader").attr("opacity", 0);

    const intersects = (a: LabelBox, b: LabelBox): boolean =>
      a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

    const pendingLabels: Array<{
      candidate: LabelCandidate;
      chosen: LabelPlacement;
      tspans: NodeListOf<SVGTSpanElement>;
      anchorX: number;
      anchorY: number;
    }> = [];

    for (const candidate of candidates) {
      if (!candidate.force && shown >= maxLabels) break;

      const anchorX = candidate.anchorX * currentZoom + currentTransform.x;
      const anchorY = candidate.anchorY * currentZoom + currentTransform.y;
      if (
        anchorX < -20 ||
        anchorX > width + 20 ||
        anchorY < -20 ||
        anchorY > height + 20
      ) {
        continue;
      }
      if (
        controlObstacles.some(
          (box) =>
            anchorX >= box.left &&
            anchorX <= box.right &&
            anchorY >= box.top &&
            anchorY <= box.bottom,
        )
      ) {
        continue;
      }

      const tspans = candidate.element.querySelectorAll<SVGTSpanElement>("tspan");
      const bbox = candidate.element.getBBox();
      let screenWidth = bbox.width * currentZoom;
      if (tspans.length > 0) {
        screenWidth = 0;
        tspans.forEach((tspan) => {
          screenWidth = Math.max(screenWidth, tspan.getComputedTextLength() * currentZoom);
        });
      }
      const screenHeight = Math.max(
        bbox.height * currentZoom,
        tspans.length > 0 ? lineHeight * tspans.length : lineHeight,
      );
      const baselineAttr = Number(candidate.element.getAttribute("y") ?? 0);
      const baselineOffset = Math.max(
        lineHeight * 0.82,
        (baselineAttr - bbox.y) * currentZoom,
      );
      const labelWidth = Math.min(width - 16, Math.max(9, screenWidth + 6));
      const labelHeight = screenHeight + 2;
      const placements = labelPlacements(
        anchorX,
        anchorY,
        labelWidth,
        labelHeight,
        candidate.radius,
        baselineOffset,
      );

      let fallback: { placement: LabelPlacement; collisions: number } | null = null;
      let chosen: LabelPlacement | null = null;

      for (const placement of placements) {
        const { box } = placement;
        const inBounds =
          box.left >= 6 &&
          box.right <= width - 6 &&
          box.top >= 6 &&
          box.bottom <= height - 6;
        if (!inBounds) continue;
        if (controlObstacles.some((other) => intersects(box, other))) continue;

        const collisions =
          obstacles.filter((other) => intersects(box, other)).length +
          occupied.filter((other) => intersects(box, other)).length;
        if (!fallback || collisions < fallback.collisions) {
          fallback = { placement, collisions };
        }
        if (collisions === 0) {
          chosen = placement;
          break;
        }
      }

      if (!chosen && candidate.force) chosen = fallback?.placement ?? null;
      // Normal timeline views must keep every visible person identifiable. If
      // there is genuinely no clean slot, prefer a readable label over hiding it.
      if (!chosen && !showAll) chosen = fallback?.placement ?? null;
      if (!chosen) continue;

      pendingLabels.push({
        candidate,
        chosen,
        tspans,
        anchorX,
        anchorY,
      });
      occupied.push(chosen.box);
      shown++;
    }

    // Measure every visible label first, then apply all placement writes once.
    // Interleaving getBBox() with attribute updates forces repeated layout.
    for (const { candidate, chosen, tspans, anchorX, anchorY } of pendingLabels) {
      const localX = (chosen.x - currentTransform.x) / currentZoom;
      const localY = (chosen.y - currentTransform.y) / currentZoom;
      d3.select(candidate.element)
        .attr("x", localX)
        .attr("y", localY)
        .attr("text-anchor", chosen.anchor)
        .classed("visible", true);
      if (tspans.length > 0) {
        tspans.forEach((tspan) => tspan.setAttribute("x", String(localX)));
      }

      const bx = chosen.box;
      const endX = Math.max(bx.left, Math.min(anchorX, bx.right));
      const endY = Math.max(bx.top, Math.min(anchorY, bx.bottom));
      const dx = endX - anchorX;
      const dy = endY - anchorY;
      const length = Math.max(1, Math.hypot(dx, dy));
      const startX = anchorX + (dx / length) * candidate.radius;
      const startY = anchorY + (dy / length) * candidate.radius;

      leaderFor(candidate.key)
        .attr("x1", (startX - currentTransform.x) / currentZoom)
        .attr("y1", (startY - currentTransform.y) / currentZoom)
        .attr("x2", (endX - currentTransform.x) / currentZoom)
        .attr("y2", (endY - currentTransform.y) / currentZoom)
        .attr("opacity", 0.62);
    }

    const shownKeys = new Set(pendingLabels.map(({ candidate }) => candidate.key));
    labels().classed("visible", (d) => shownKeys.has(`p:${d.id}`));
    renderLenses(lensGroups, lang);
  }

  function applyState(): void {
    const year = store.get("year");
    const selectedId = store.get("selectedId");
    const spotlightId = store.get("spotlightId");
    const schoolFilter = store.get("schoolFilter");
    const showAll = store.get("showAllPhilosophers");
    const query = store.get("searchQuery").trim().toLowerCase();

    dots().each(function (d) {
      const prox = lifespanProximity(d, year);
      const effectiveProx = showAll ? 1 : prox;
      const matchesQuery =
        !query ||
        d.name_zh.toLowerCase().includes(query) ||
        d.name_en.toLowerCase().includes(query) ||
        d.id.includes(query);
      const matchesSchool = !schoolFilter || d.schools.includes(schoolFilter);
      const visible = matchesQuery && matchesSchool;

      d3.select(this)
        .attr("opacity", visible ? effectiveProx : 0.04)
        .classed("dim", visible ? effectiveProx < 0.2 : true)
        .classed("active", visible && effectiveProx >= 0.5)
        .classed("selected", d.id === selectedId)
        .classed("spotlight", d.id === spotlightId);
    });

    hits().each(function (d) {
      const prox = lifespanProximity(d, year);
      const effectiveProx = showAll ? 1 : prox;
      const matchesQuery =
        !query ||
        d.name_zh.toLowerCase().includes(query) ||
        d.name_en.toLowerCase().includes(query) ||
        d.id.includes(query);
      const matchesSchool = !schoolFilter || d.schools.includes(schoolFilter);
      const interactive = matchesQuery && matchesSchool && effectiveProx >= 0.2;
      d3.select(this).style("pointer-events", interactive ? "all" : "none");
    });

    renderLabels();

    const era = eraForYear(year);
    if (eraNameEl && eraNameEl.textContent !== era.name_zh) {
      eraNameEl.textContent = era.name_zh;
    }
    requestEra(era);
  }

  zoom = d3
    .zoom<SVGSVGElement, unknown>()
    .scaleExtent([1, 8])
    .extent([
      [0, 0],
      [width, height],
    ])
    .filter((event: MouseEvent | WheelEvent | TouchEvent) => {
      if (event.type === "dblclick") return false;
      return !(event as MouseEvent).button;
    })
    .on("zoom", (event) => {
      const transform = event.transform;
      currentTransform = transform;
      currentZoom = transform.k;
      mainGroup.attr("transform", transform.toString());
      applyVisualScale();
      syncResetButton();
      const expanded = currentZoom >= LABEL_EXPAND_ZOOM;
      const zoomBucket = Math.max(1, Math.floor(currentZoom));
      if (
        expanded !== labelsExpanded ||
        (expanded && zoomBucket !== lastLabelZoomBucket)
      ) {
        renderLabels();
      }
      if (event.sourceEvent) {
        window.dispatchEvent(new CustomEvent("camera:user-exit"));
      }
    })
    .on("end", () => {
      renderLabels();
    });

  svg.call(zoom as never);
  resetViewBtn?.addEventListener("click", () => {
    svg
      .transition("camera")
      .duration(450)
      .ease(d3.easeCubicInOut)
      .call(zoom.transform as never, d3.zoomIdentity);
  });
  svg.on("dblclick", () => {
    svg
      .transition()
      .duration(450)
      .call(zoom.transform as never, d3.zoomIdentity);
  });
  svg.on("click", (event: MouseEvent) => {
    const target = event.target as Element;
    if (target.tagName === "circle" && target.classList.contains("philosopher")) {
      return;
    }
    store.set({ selectedId: null });
  });

  window.addEventListener("camera:target", (event) => {
    const detail = (
      event as CustomEvent<{
        lng: number;
        lat: number;
        scale: number;
        durationMs: number;
        inset?: { left?: number; right?: number; top?: number; bottom?: number };
      }>
    ).detail;
    const xy = projection([detail.lng, detail.lat]);
    if (!xy) return;
    const left = Math.max(0, Math.min(width - 1, detail.inset?.left ?? 0));
    const right = Math.max(0, Math.min(width - left - 1, detail.inset?.right ?? 0));
    const top = Math.max(0, Math.min(height - 1, detail.inset?.top ?? 0));
    const bottom = Math.max(
      0,
      Math.min(height - top - 1, detail.inset?.bottom ?? 0),
    );
    const targetX = left + (width - left - right) / 2;
    const targetY = top + (height - top - bottom) / 2;
    const tx = targetX - xy[0] * detail.scale;
    const ty = targetY - xy[1] * detail.scale;
    const transform = d3.zoomIdentity.translate(tx, ty).scale(detail.scale);
    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    svg
      .transition("camera")
      .duration(reducedMotion ? 0 : Math.max(120, detail.durationMs))
      .ease(d3.easeCubicInOut)
      .call(zoom.transform as never, transform);
  });

  updateViewport(width, height, false);
  store.subscribe(() => applyState());
  applyState();
  await requestEra(eraForYear(store.get("year")));

  let resizeTimer: number | null = null;
  const resizeObserver = new ResizeObserver(() => {
    if (resizeTimer !== null) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resizeTimer = null;
      const next = measureRoot(rootEl);
      if (
        Math.abs(next.width - width) < 1 &&
        Math.abs(next.height - height) < 1
      ) {
        return;
      }
      updateViewport(next.width, next.height, true);
      applyState();
    }, 80);
  });
  resizeObserver.observe(rootEl);
}
