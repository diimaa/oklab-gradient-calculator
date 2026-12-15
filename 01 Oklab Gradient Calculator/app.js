/* Oklab Gradient — логика редактора: модель градиента, интерполяция RGB/Oklab,
   история действий, предпросмотры и экспорт. Подключается после color-names.js. */

const POSITION_STEP = 0.1;
const COARSE_POSITION_STEP = 1;
const DRAG_DELAY = 180;
const DRAG_THRESHOLD = 5;
const HISTORY_LIMIT = 3;
const SAMPLE_COUNT = 1001;
const MAX_SHORT_INTERMEDIATES = 8;
const CONTRAST_CANDIDATES = Array.from({ length: 33 }, (_, index) => Math.min(255, index * 8));
const hexRegex = /^#[0-9A-F]{6}$/;
const labCache = new Map();
const luminanceCache = new Map();
const colorNameCache = new Map();
let nextStopId = 1;
let currentModel = null;
let dragState = null;
let pendingDrag = null;
let hoverStopId = null;
let ignoredHoverId = null;
let diagonalPreview = false;
let previewPointer = null;
let showColorNames = false;
let dragHistoryBefore = null;
let insertionPreviewPosition = null;
let trackPointerInside = false;
let dragRenderQueued = false;
let toastTimer = null;
const actionHistory = { undo: [], redo: [], groups: new Map() };

const $ = (id) => document.getElementById(id);
const canvas = $("gradientCanvas");
const linearCanvas = $("linearCanvas");
const stopTrack = $("stopTrack");
const output = $("output");
const gradientTagNodes = [...document.querySelectorAll(".gradient-tag")];
const previewFrameNodes = [...document.querySelectorAll(".preview-frame")];

const clamp = (min, value, max) => Math.min(max, Math.max(min, value));
const quantizePosition = (value) => Math.round(clamp(0, Number(value), 100) * 10) / 10;
const formatPosition = (value) => value.toFixed(1);
const formatPositionForUser = (value) => formatPosition(value).replace(".", ",");
const getColorName = (hex) => {
    if (!colorNameCache.has(hex)) {
        colorNameCache.set(hex, window.ColorNames ? window.ColorNames.name(hex) : "Unknown");
    }
    return colorNameCache.get(hex);
};
const formatHex = (hex) => showColorNames ? `${hex}, ${getColorName(hex)}` : hex;
const withColorName = (record) => showColorNames ? { ...record, name: getColorName(record.hex) } : record;
const cssColorName = (hex) => showColorNames ? ` /* ${getColorName(hex)} */` : "";

const createStop = (hex, position) => ({
    id: `stop-${nextStopId++}`,
    hex,
    position: quantizePosition(position)
});

const createDefaultStops = () => [createStop("#FFFFFF", 0), createStop("#000000", 100)];
const initialStops = createDefaultStops();
const state = {
    stops: initialStops,
    selectedId: initialStops[0].id,
    activeFormat: "short"
};

const normalizeHex = (value) => {
    if (!value) return null;
    let hex = String(value).trim().toUpperCase();
    if (!hex.startsWith("#")) hex = `#${hex}`;
    return hexRegex.test(hex) ? hex : null;
};

const hexToSrgb = (hex) => {
    const value = hex.slice(1);
    return {
        r: parseInt(value.slice(0, 2), 16) / 255,
        g: parseInt(value.slice(2, 4), 16) / 255,
        b: parseInt(value.slice(4, 6), 16) / 255
    };
};

const srgbToLinear = (channel) => channel <= 0.04045
    ? channel / 12.92
    : Math.pow((channel + 0.055) / 1.055, 2.4);

const linearToSrgb = (channel) => channel <= 0.0031308
    ? 12.92 * channel
    : 1.055 * Math.pow(channel, 1 / 2.4) - 0.055;

const linearSrgbToOklab = ({ r, g, b }) => {
    const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
    const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
    const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
    const lRoot = Math.cbrt(l);
    const mRoot = Math.cbrt(m);
    const sRoot = Math.cbrt(s);
    return {
        L: 0.2104542553 * lRoot + 0.793617785 * mRoot - 0.0040720468 * sRoot,
        a: 1.9779984951 * lRoot - 2.428592205 * mRoot + 0.4505937099 * sRoot,
        b: 0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.808675766 * sRoot
    };
};

const oklabToLinearSrgb = ({ L, a, b }) => {
    const lRoot = L + 0.3963377774 * a + 0.2158037573 * b;
    const mRoot = L - 0.1055613458 * a - 0.0638541728 * b;
    const sRoot = L - 0.0894841775 * a - 1.291485548 * b;
    const l = lRoot ** 3;
    const m = mRoot ** 3;
    const s = sRoot ** 3;
    return {
        r: 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
    };
};

const getOklab = (hex) => {
    if (!labCache.has(hex)) {
        const srgb = hexToSrgb(hex);
        labCache.set(hex, linearSrgbToOklab({
            r: srgbToLinear(srgb.r),
            g: srgbToLinear(srgb.g),
            b: srgbToLinear(srgb.b)
        }));
    }
    return labCache.get(hex);
};

const srgbToHex = ({ r, g, b }) => `#${[r, g, b].map((channel) => {
    const value = Math.round(clamp(0, channel, 1) * 255);
    return value.toString(16).padStart(2, "0");
}).join("").toUpperCase()}`;

const oklabToHex = (lab) => {
    const linear = oklabToLinearSrgb(lab);
    return srgbToHex({
        r: linearToSrgb(linear.r),
        g: linearToSrgb(linear.g),
        b: linearToSrgb(linear.b)
    });
};

const sortStops = () => state.stops.sort((a, b) => a.position - b.position);

const getGradientStops = () => {
    const points = state.stops.map((stop) => ({ ...stop, kind: "anchor" }));
    const first = points[0];
    const last = points[points.length - 1];
    if (first.position > 0) {
        points.unshift({ ...first, id: `virtual-start-${first.id}`, sourceId: first.id, position: 0, kind: "virtual" });
    }
    if (last.position < 100) {
        points.push({ ...last, id: `virtual-end-${last.id}`, sourceId: last.id, position: 100, kind: "virtual" });
    }
    return points;
};

const createSampler = (points, toSpace, interpolate) => {
    const samples = points.map((point) => ({ ...point, space: toSpace(point.hex) }));
    return (position) => {
        const p = clamp(0, position, 100);
        if (p <= samples[0].position) return samples[0].hex;
        if (p >= samples[samples.length - 1].position) return samples[samples.length - 1].hex;
        const exact = samples.find((point) => point.position === p);
        if (exact) return exact.hex;
        let low = 0;
        let high = samples.length - 1;
        while (high - low > 1) {
            const middle = (low + high) >> 1;
            if (samples[middle].position < p) low = middle;
            else high = middle;
        }
        const left = samples[low];
        const right = samples[high];
        const distance = right.position - left.position;
        if (distance <= 0) return right.hex;
        return interpolate(left.space, right.space, (p - left.position) / distance);
    };
};

const createOklabSampler = (points) => createSampler(points, getOklab, (left, right, t) => oklabToHex({
    L: left.L + (right.L - left.L) * t,
    a: left.a + (right.a - left.a) * t,
    b: left.b + (right.b - left.b) * t
}));

const createLinearSampler = (points) => createSampler(points, hexToSrgb, (left, right, t) => srgbToHex({
    r: left.r + (right.r - left.r) * t,
    g: left.g + (right.g - left.g) * t,
    b: left.b + (right.b - left.b) * t
}));

const estimateChannelSteps = (hexA, hexB) => {
    const a = hexToSrgb(hexA);
    const b = hexToSrgb(hexB);
    return Math.max(
        Math.abs(Math.round(a.r * 255) - Math.round(b.r * 255)),
        Math.abs(Math.round(a.g * 255) - Math.round(b.g * 255)),
        Math.abs(Math.round(a.b * 255) - Math.round(b.b * 255))
    ) + 1;
};

const buildShortStops = (points, sample) => {
    const result = points.map((point) => ({
        hex: point.hex,
        position: point.position,
        kind: point.kind
    }));
    for (let index = 0; index < points.length - 1; index++) {
        const left = points[index];
        const right = points[index + 1];
        if (right.position <= left.position || left.hex === right.hex) continue;
        const count = Math.min(MAX_SHORT_INTERMEDIATES, Math.max(0, estimateChannelSteps(left.hex, right.hex) - 2));
        for (let step = 1; step <= count; step++) {
            const position = quantizePosition(left.position + (right.position - left.position) * step / (count + 1));
            if (position === left.position || position === right.position) continue;
            result.push({ hex: sample(position), position, kind: "interpolated" });
        }
    }
    const priority = { anchor: 0, virtual: 1, interpolated: 2 };
    return result.sort((a, b) => a.position - b.position || priority[a.kind] - priority[b.kind]);
};

const buildFullChain = (sample) => {
    const chain = [];
    let current = null;
    for (let index = 0; index < SAMPLE_COUNT; index++) {
        const position = index / 10;
        const hex = sample(position);
        if (!current || current.hex !== hex) {
            if (current) chain.push(current);
            current = { hex, from: position, to: position };
        } else {
            current.to = position;
        }
    }
    if (current) chain.push(current);
    return chain;
};

const buildModel = () => {
    const points = getGradientStops();
    const sample = createOklabSampler(points);
    return {
        points,
        sample,
        linearSample: createLinearSampler(points),
        shortStops: buildShortStops(points, sample),
        fullChain: buildFullChain(sample),
        virtualStops: points.filter((point) => point.kind === "virtual")
    };
};
const buildCss = (model) => {
    const points = new Map();
    const addPoint = (position, hex) => points.set(formatPosition(position), { position, hex });
    model.fullChain.forEach((run) => {
        addPoint(run.from, run.hex);
        addPoint(run.to, run.hex);
    });
    model.points.forEach((point) => addPoint(point.position, point.hex));
    const ordered = [...points.values()].sort((a, b) => a.position - b.position);
    const body = ordered.map((point) => `  ${point.hex}${cssColorName(point.hex)} ${formatPosition(point.position)}%`).join(",\n");
    return {
        text: `linear-gradient(\n  90deg,\n${body}\n);`,
        count: ordered.length
    };
};

const buildShortCss = (model) => ({
    text: `linear-gradient(\n  90deg,\n${model.shortStops.map((point) => `  ${point.hex}${cssColorName(point.hex)} ${formatPosition(point.position)}%`).join(",\n")}\n);`,
    count: model.shortStops.length
});

const buildFullJson = (model) => JSON.stringify({
    format: "oklab-gradient",
    version: 1,
    colorSpace: "Oklab",
    hexSpace: "sRGB",
    positionStep: POSITION_STEP,
    sampleCount: SAMPLE_COUNT,
    colorCount: model.fullChain.length,
    stops: state.stops.map((stop) => withColorName({ id: stop.id, hex: stop.hex, position: stop.position })),
    virtualStops: model.virtualStops.map((stop) => withColorName({
        hex: stop.hex,
        position: stop.position,
        extendsStop: stop.sourceId
    })),
    fullChain: model.fullChain.map(withColorName)
}, null, 2);

const buildShortJson = (model) => JSON.stringify({
    format: "oklab-gradient-short",
    version: 1,
    colorSpace: "Oklab",
    hexSpace: "sRGB",
    positionStep: POSITION_STEP,
    colorCount: model.shortStops.length,
    stops: state.stops.map((stop) => withColorName({ id: stop.id, hex: stop.hex, position: stop.position })),
    virtualStops: model.virtualStops.map((stop) => withColorName({
        hex: stop.hex,
        position: stop.position,
        extendsStop: stop.sourceId
    })),
    shortChain: model.shortStops.map((point) => withColorName({
        hex: point.hex,
        position: point.position,
        kind: point.kind
    }))
}, null, 2);

const outputDefinitions = {
    short: {
        label: "Опорные, виртуальные и промежуточные точки",
        data: (model) => {
            const labels = { anchor: "опорная", virtual: "виртуальная", interpolated: "Oklab" };
            return {
                text: model.shortStops.map((point) => `${formatHex(point.hex)}  ${formatPositionForUser(point.position)}%  ${labels[point.kind]}`).join("\n"),
                meta: `${model.shortStops.length} точек · до ${MAX_SHORT_INTERMEDIATES} промежуточных на сегмент`
            };
        }
    },
    full: {
        label: "Полная упорядоченная цепочка HEX",
        data: (model) => ({
            text: model.fullChain.map((run) => formatHex(run.hex)).join("\n"),
            meta: `${model.fullChain.length} цветов · соседние повторы объединены`
        })
    },
    cssFull: {
        label: "Полный CSS с рассчитанными Oklab-точками",
        data: (model) => {
            const css = buildCss(model);
            return { text: css.text, meta: `${css.count} CSS-точек · угол 90°` };
        }
    },
    cssShort: {
        label: "Компактный CSS на основе списка «Кратко»",
        data: (model) => {
            const css = buildShortCss(model);
            return { text: css.text, meta: `${css.count} CSS-точек · компактный вариант` };
        }
    },
    jsonFull: {
        label: "Полные опорные точки, виртуальные границы и диапазоны цветов",
        data: (model) => ({
            text: buildFullJson(model),
            meta: `${SAMPLE_COUNT} позиция расчета · полная структура данных`
        })
    },
    jsonShort: {
        label: "Компактный JSON на основе списка «Кратко»",
        data: (model) => ({
            text: buildShortJson(model),
            meta: `${model.shortStops.length} точек · компактная структура данных`
        })
    }
};

const getLuminance = (hex) => {
    if (!luminanceCache.has(hex)) {
        const srgb = hexToSrgb(hex);
        luminanceCache.set(hex,
            0.2126 * srgbToLinear(srgb.r) +
            0.7152 * srgbToLinear(srgb.g) +
            0.0722 * srgbToLinear(srgb.b)
        );
    }
    return luminanceCache.get(hex);
};

const getIndicatorColor = (position, sample) => {
    const left = getLuminance(sample(quantizePosition(position - POSITION_STEP)));
    const right = getLuminance(sample(quantizePosition(position + POSITION_STEP)));
    let bestColor = "#000000";
    let bestScore = -1;
    CONTRAST_CANDIDATES.forEach((value) => {
        const color = `#${value.toString(16).padStart(2, "0").repeat(3).toUpperCase()}`;
        const luminance = getLuminance(color);
        const leftContrast = (Math.max(left, luminance) + 0.05) / (Math.min(left, luminance) + 0.05);
        const rightContrast = (Math.max(right, luminance) + 0.05) / (Math.min(right, luminance) + 0.05);
        const score = Math.min(leftContrast, rightContrast);
        if (score > bestScore) {
            bestScore = score;
            bestColor = color;
        }
    });
    return bestColor;
};

const updateIndicators = () => {
    const activeId = dragState ? dragState.id : hoverStopId;
    const stop = diagonalPreview ? null : state.stops.find((item) => item.id === activeId);
    [
        [$("linearIndicator"), currentModel ? currentModel.linearSample : null],
        [$("oklabIndicator"), currentModel ? currentModel.sample : null]
    ].forEach(([indicator, sample]) => {
        if (!stop || !sample) {
            indicator.hidden = true;
            return;
        }
        indicator.hidden = false;
        indicator.style.left = `${stop.position}%`;
        indicator.style.background = getIndicatorColor(stop.position, sample);
    });
};

const getDiagonalGeometry = (width, height) => {
    const dx = (width + height) / 2;
    const dy = -dx;
    return {
        startX: width / 2 - dx / 2,
        startY: height / 2 - dy / 2,
        endX: width / 2 + dx / 2,
        endY: height / 2 + dy / 2,
        dx,
        dy
    };
};

const getPreviewPosition = (frame, clientX, clientY) => {
    const bounds = frame.getBoundingClientRect();
    const x = clamp(0, clientX - bounds.left, bounds.width);
    const y = clamp(0, clientY - bounds.top, bounds.height);
    if (!diagonalPreview) return bounds.width ? x / bounds.width * 100 : 0;
    const geometry = getDiagonalGeometry(bounds.width, bounds.height);
    const lengthSquared = geometry.dx ** 2 + geometry.dy ** 2;
    if (!lengthSquared) return 0;
    const progress = ((x - geometry.startX) * geometry.dx + (y - geometry.startY) * geometry.dy) / lengthSquared;
    return clamp(0, progress * 100, 100);
};

const hideColorTooltips = () => {
    $("linearColorTooltip").hidden = true;
    $("oklabColorTooltip").hidden = true;
};

const updateColorTooltips = () => {
    if (!previewPointer || !currentModel) return;
    const { frame, clientX, clientY } = previewPointer;
    const bounds = frame.getBoundingClientRect();
    const x = clamp(0, clientX - bounds.left, bounds.width);
    const y = clamp(0, clientY - bounds.top, bounds.height);
    const position = getPreviewPosition(frame, clientX, clientY);
    [
        [$("linearColorTooltip"), currentModel.linearSample(position)],
        [$("oklabColorTooltip"), currentModel.sample(position)]
    ].forEach(([tooltip, hex]) => {
        tooltip.hidden = false;
        tooltip.querySelector("strong").textContent = hex;
        const tooltipWidth = tooltip.offsetWidth;
        tooltip.style.left = `${bounds.width <= tooltipWidth + 12
            ? bounds.width / 2
            : clamp(tooltipWidth / 2 + 6, x, bounds.width - tooltipWidth / 2 - 6)}px`;
        const below = y < 50;
        tooltip.classList.toggle("is-below", below);
        tooltip.style.top = `${below ? y + 12 : y - 10}px`;
    });
};

/* Отрисовка canvas: горизонтальный градиент строится одной полосой пикселей
   через ImageData и растягивается одним drawImage — это заметно быстрее
   серии из тысяч fillRect на каждый кадр. */
const stripCanvas = document.createElement("canvas");
const stripContext = stripCanvas.getContext("2d");
let stripImage = null;

const drawCanvas = (target, sample) => {
    const bounds = target.getBoundingClientRect();
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(bounds.width * ratio));
    const height = Math.max(1, Math.round(bounds.height * ratio));
    if (target.width !== width || target.height !== height) {
        target.width = width;
        target.height = height;
    }
    const context = target.getContext("2d");
    if (diagonalPreview) {
        const geometry = getDiagonalGeometry(width, height);
        const gradient = context.createLinearGradient(geometry.startX, geometry.startY, geometry.endX, geometry.endY);
        for (let index = 0; index < SAMPLE_COUNT; index++) {
            const progress = index / (SAMPLE_COUNT - 1);
            gradient.addColorStop(progress, sample(progress * 100));
        }
        context.fillStyle = gradient;
        context.fillRect(0, 0, width, height);
        return;
    }
    if (stripCanvas.width !== width || !stripImage) {
        stripCanvas.width = width;
        stripCanvas.height = 1;
        stripImage = stripContext.createImageData(width, 1);
    }
    const pixels = stripImage.data;
    for (let x = 0; x < width; x++) {
        const position = width === 1 ? 0 : x / (width - 1) * 100;
        const hex = sample(position);
        const offset = x * 4;
        pixels[offset] = parseInt(hex.slice(1, 3), 16);
        pixels[offset + 1] = parseInt(hex.slice(3, 5), 16);
        pixels[offset + 2] = parseInt(hex.slice(5, 7), 16);
        pixels[offset + 3] = 255;
    }
    stripContext.putImageData(stripImage, 0, 0);
    context.imageSmoothingEnabled = false;
    context.drawImage(stripCanvas, 0, 0, width, height);
    context.imageSmoothingEnabled = true;
};

const drawPreview = (model) => {
    gradientTagNodes.forEach((tag) => {
        if (!tag.dataset.defaultLabel) tag.dataset.defaultLabel = tag.textContent;
        tag.textContent = diagonalPreview ? "45°" : tag.dataset.defaultLabel;
    });
    previewFrameNodes.forEach((frame) => frame.classList.toggle("is-diagonal", diagonalPreview));
    drawCanvas(linearCanvas, model.linearSample);
    drawCanvas(canvas, model.sample);
    updateIndicators();
    updateColorTooltips();
};

const setDiagonalPreview = (active) => {
    if (diagonalPreview === active) return;
    diagonalPreview = active;
    if (currentModel) drawPreview(currentModel);
};

previewFrameNodes.forEach((frame) => {
    frame.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        previewPointer = { frame, clientX: event.clientX, clientY: event.clientY };
        setDiagonalPreview(true);
        updateColorTooltips();
    });
    frame.addEventListener("pointermove", (event) => {
        previewPointer = { frame, clientX: event.clientX, clientY: event.clientY };
        updateColorTooltips();
    });
    frame.addEventListener("pointerleave", () => {
        if (previewPointer && previewPointer.frame === frame) previewPointer = null;
        hideColorTooltips();
    });
});
window.addEventListener("pointerup", () => setDiagonalPreview(false));
window.addEventListener("pointercancel", () => {
    previewPointer = null;
    setDiagonalPreview(false);
    hideColorTooltips();
});
window.addEventListener("blur", () => {
    previewPointer = null;
    setDiagonalPreview(false);
    hideColorTooltips();
});

const renderHandles = (model) => {
    stopTrack.querySelectorAll(".virtual-stop, .stop-handle").forEach((node) => node.remove());
    model.virtualStops.forEach((stop) => {
        const marker = document.createElement("div");
        marker.className = "virtual-stop";
        marker.style.left = `${stop.position}%`;
        marker.style.setProperty("--stop-color", stop.hex);
        marker.title = `Виртуальная граница: ${stop.hex}, ${formatPositionForUser(stop.position)}%`;
        stopTrack.appendChild(marker);
    });
    state.stops.forEach((stop) => {
        const handle = document.createElement("button");
        handle.type = "button";
        handle.className = `stop-handle${stop.id === state.selectedId ? " is-selected" : ""}`;
        handle.dataset.id = stop.id;
        handle.style.left = `${stop.position}%`;
        handle.style.setProperty("--stop-color", stop.hex);
        handle.setAttribute("role", "slider");
        handle.setAttribute("aria-label", `Цвет ${stop.hex}`);
        handle.setAttribute("aria-valuemin", "0");
        handle.setAttribute("aria-valuemax", "100");
        handle.setAttribute("aria-valuenow", formatPosition(stop.position));
        handle.setAttribute("aria-valuetext", `${formatPositionForUser(stop.position)} процентов`);
        handle.setAttribute("aria-orientation", "horizontal");
        handle.innerHTML = `<span class="stop-stem" aria-hidden="true"></span><span class="stop-swatch" aria-hidden="true"></span><span class="stop-position" aria-hidden="true">${formatPositionForUser(stop.position)}%</span>`;
        stopTrack.appendChild(handle);
    });
    let insertionMarker = $("insertionMarker");
    if (!insertionMarker) {
        insertionMarker = document.createElement("div");
        insertionMarker.id = "insertionMarker";
        insertionMarker.className = "insertion-marker";
        insertionMarker.setAttribute("aria-hidden", "true");
        insertionMarker.innerHTML = '<span class="insertion-stem"></span><span class="insertion-swatch"></span><span class="insertion-position"></span>';
        stopTrack.appendChild(insertionMarker);
    }
    updateInsertionMarker();
    stopTrack.classList.toggle("is-dragging", Boolean(dragState));
};

const renderQuantizeState = () => {
    $("quantizeStops").disabled = state.stops.every((item) => Number.isInteger(item.position));
    $("quantizeStops").title = $("quantizeStops").disabled ? "Все позиции уже целочисленные" : "Округлить все позиции до целых процентов";
};

const stopListRowHtml = (stop, index) => {
    const number = index + 1;
    const selected = stop.id === state.selectedId ? " is-selected" : "";
    const canRemove = state.stops.length > 2;
    return `<li class="stop-list-row${selected}" data-id="${stop.id}">
        <button class="stop-list-index" type="button" data-action="select" data-id="${stop.id}" title="Выбрать цвет ${number}" aria-label="Выбрать цвет ${number}">${number}</button>
        <input class="color-input stop-list-color" type="color" value="${stop.hex.toLowerCase()}" data-id="${stop.id}" data-field="color" aria-label="Палитра цвета ${number}" />
        <input class="text-input stop-list-hex" type="text" value="${stop.hex}" maxlength="7" autocomplete="off" spellcheck="false" data-id="${stop.id}" data-field="hex" aria-label="HEX-цвет точки ${number}" />
        <div class="position-wrap stop-list-position">
            <input class="position-input" type="text" inputmode="decimal" value="${formatPositionForUser(stop.position)}" data-id="${stop.id}" data-field="position" role="spinbutton" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${formatPosition(stop.position)}" aria-valuetext="${formatPositionForUser(stop.position)} процентов" aria-label="Позиция цвета ${number}, проценты" />
            <span class="position-suffix">%</span>
        </div>
        <button class="button button-danger stop-list-remove" type="button" data-action="delete" data-id="${stop.id}" aria-label="Удалить цвет ${number}"${canRemove ? "" : " disabled"} title="${canRemove ? "Удалить цвет" : "В градиенте должно остаться минимум два цвета"}">
            <img class="icon" src="i/icon-trash.svg" alt="" />
        </button>
    </li>`;
};

const renderStopsList = () => {
    const list = $("stopsList");
    if (!list) return;
    const active = document.activeElement;
    const focusActive = active && list.contains(active) && active.dataset && active.dataset.field ? active : null;
    const signature = state.stops.map((stop) => stop.id).join(",");
    if (list.dataset.signature !== signature) {
        list.dataset.signature = signature;
        list.innerHTML = state.stops.map((stop, index) => stopListRowHtml(stop, index)).join("");
        if (focusActive) {
            const input = list.querySelector(`[data-id="${focusActive.dataset.id}"][data-field="${focusActive.dataset.field}"]`);
            if (input) {
                input.value = focusActive.value;
                input.focus({ preventScroll: true });
                if (input.type !== "number" && typeof focusActive.selectionStart === "number") {
                    try { input.setSelectionRange(focusActive.selectionStart, focusActive.selectionEnd); } catch (error) {}
                }
            }
        }
        return;
    }
    const canRemove = state.stops.length > 2;
    state.stops.forEach((stop) => {
        const row = list.querySelector(`.stop-list-row[data-id="${stop.id}"]`);
        if (!row) return;
        row.classList.toggle("is-selected", stop.id === state.selectedId);
        const colorInput = row.querySelector('[data-field="color"]');
        if (colorInput && colorInput !== focusActive) {
            const normalized = stop.hex.toLowerCase();
            if (colorInput.value !== normalized) colorInput.value = normalized;
        }
        const hexInputRow = row.querySelector('[data-field="hex"]');
        if (hexInputRow && hexInputRow !== focusActive && hexInputRow.value !== stop.hex) {
            hexInputRow.value = stop.hex;
            hexInputRow.removeAttribute("aria-invalid");
        }
        const positionField = row.querySelector('[data-field="position"]');
        if (positionField && positionField !== focusActive) {
            const formatted = formatPositionForUser(stop.position);
            if (positionField.value !== formatted) positionField.value = formatted;
            positionField.setAttribute("aria-valuenow", formatPosition(stop.position));
            positionField.setAttribute("aria-valuetext", `${formatted} процентов`);
            positionField.removeAttribute("aria-invalid");
        }
        const removeButton = row.querySelector('[data-action="delete"]');
        if (removeButton) {
            removeButton.disabled = !canRemove;
            removeButton.title = canRemove ? "Удалить цвет" : "В градиенте должно остаться минимум два цвета";
        }
    });
};

const renderOutput = (model) => {
    document.querySelectorAll(".tab").forEach((tab) => {
        const active = tab.dataset.format === state.activeFormat;
        tab.setAttribute("aria-selected", String(active));
        tab.tabIndex = active ? 0 : -1;
    });
    const definition = outputDefinitions[state.activeFormat];
    const data = definition.data(model);
    $("outputLabel").textContent = definition.label;
    $("outputMeta").textContent = data.meta;
    $("outputPanel").setAttribute("aria-labelledby", `tab-${state.activeFormat}`);
    $("downloadJson").hidden = !state.activeFormat.startsWith("json");
    if (output.value !== data.text) output.value = data.text;
};

const render = () => {
    sortStops();
    currentModel = buildModel();
    drawPreview(currentModel);
    renderHandles(currentModel);
    renderQuantizeState();
    renderStopsList();
    renderOutput(currentModel);
    $("stopCount").textContent = state.stops.length;
    $("virtualCount").textContent = currentModel.virtualStops.length;
    $("colorCount").textContent = currentModel.fullChain.length.toLocaleString("ru-RU");
    const notice = $("virtualNotice");
    notice.hidden = currentModel.virtualStops.length === 0;
    if (!notice.hidden) {
        const details = currentModel.virtualStops.map((stop) => `${stop.hex} на ${formatPositionForUser(stop.position)}%`).join(" и ");
        notice.textContent = `Автоматические виртуальные точки: ${details}. Данные включены в результаты и экспорт.`;
    }
};

const focusStop = (id) => {
    requestAnimationFrame(() => {
        const handle = [...stopTrack.querySelectorAll(".stop-handle")].find((item) => item.dataset.id === id);
        if (handle) handle.focus({ preventScroll: true });
    });
};

const captureHistorySnapshot = () => {
    sortStops();
    return {
        stops: state.stops.map((stop) => ({ id: stop.id, hex: stop.hex, position: stop.position })),
        selectedId: state.selectedId
    };
};

const historySignature = (snapshot) => JSON.stringify(snapshot.stops);

const renderHistoryControls = () => {
    [
        ["undoAction", actionHistory.undo.length, "Отменить (Ctrl/Cmd + Z)", "Нет более ранних действий для отмены"],
        ["redoAction", actionHistory.redo.length, "Вернуть (Ctrl + Y / Cmd + Shift + Z)", "Нет более новых действий для повтора"]
    ].forEach(([id, count, availableTitle, emptyTitle]) => {
        const button = $(id);
        button.classList.toggle("is-empty", count === 0);
        button.title = count ? `${availableTitle}. Доступно: ${count}` : emptyTitle;
    });
};

const recordHistory = (before) => {
    if (!before) return;
    const after = captureHistorySnapshot();
    if (historySignature(before) === historySignature(after)) return;
    $("historyNotice").hidden = true;
    actionHistory.undo.push(before);
    if (actionHistory.undo.length > HISTORY_LIMIT) actionHistory.undo.shift();
    actionHistory.redo = [];
    renderHistoryControls();
};

const commitHistoryGroup = (key) => {
    const group = actionHistory.groups.get(key);
    if (!group) return;
    clearTimeout(group.timer);
    actionHistory.groups.delete(key);
    recordHistory(group.before);
};

const flushHistoryGroups = () => {
    [...actionHistory.groups.keys()].forEach(commitHistoryGroup);
};

const scheduleHistoryGroup = (key, before) => {
    const existing = actionHistory.groups.get(key);
    if (existing) clearTimeout(existing.timer);
    actionHistory.groups.set(key, {
        before,
        timer: setTimeout(() => commitHistoryGroup(key), 450)
    });
};

const historyBeforeForGroup = (key) => {
    const group = actionHistory.groups.get(key);
    return group ? group.before : captureHistorySnapshot();
};

const applyHistorySnapshot = (snapshot) => {
    if (pendingDrag) {
        clearTimeout(pendingDrag.timer);
        pendingDrag = null;
    }
    dragState = null;
    dragHistoryBefore = null;
    hoverStopId = null;
    state.stops = snapshot.stops.map((stop) => ({ ...stop }));
    state.selectedId = snapshot.stops.some((stop) => stop.id === snapshot.selectedId)
        ? snapshot.selectedId
        : state.stops[0].id;
    render();
    renderHistoryControls();
    focusStop(state.selectedId);
};

const showHistoryNotice = (message) => {
    const notice = $("historyNotice");
    notice.textContent = message;
    notice.hidden = false;
};

const undoAction = () => {
    flushHistoryGroups();
    if (!actionHistory.undo.length) {
        showHistoryNotice("Нет более ранних действий для отмены.");
        return;
    }
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const current = captureHistorySnapshot();
    const previous = actionHistory.undo.pop();
    actionHistory.redo.push(current);
    if (actionHistory.redo.length > HISTORY_LIMIT) actionHistory.redo.shift();
    applyHistorySnapshot(previous);
    showHistoryNotice(`Действие отменено. Осталось отмен: ${actionHistory.undo.length}.`);
};

const redoAction = () => {
    flushHistoryGroups();
    if (!actionHistory.redo.length) {
        showHistoryNotice("Нет более новых действий для повтора.");
        return;
    }
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const current = captureHistorySnapshot();
    const next = actionHistory.redo.pop();
    actionHistory.undo.push(current);
    if (actionHistory.undo.length > HISTORY_LIMIT) actionHistory.undo.shift();
    applyHistorySnapshot(next);
    showHistoryNotice(`Действие восстановлено. Доступно повторов: ${actionHistory.redo.length}.`);
};

const selectStop = (id, focus = false) => {
    if (!state.stops.some((stop) => stop.id === id)) return;
    state.selectedId = id;
    render();
    if (focus) focusStop(id);
};

const getNextStopPosition = () => {
    const boundaries = [{ position: 0 }, ...state.stops, { position: 100 }];
    let largestGap = { start: 0, end: 100, size: -1 };
    for (let index = 0; index < boundaries.length - 1; index++) {
        const start = boundaries[index].position;
        const end = boundaries[index + 1].position;
        if (end - start > largestGap.size) largestGap = { start, end, size: end - start };
    }
    return quantizePosition((largestGap.start + largestGap.end) / 2);
};

const getInsertionPosition = () => insertionPreviewPosition === null ? getNextStopPosition() : insertionPreviewPosition;

const updateInsertionMarker = () => {
    const marker = $("insertionMarker");
    if (!marker) return;
    const position = getInsertionPosition();
    marker.style.left = `${position}%`;
    marker.title = `Новый цвет: ${formatPositionForUser(position)}%`;
    marker.querySelector(".insertion-position").textContent = `+ ${formatPositionForUser(position)}%`;
    marker.classList.toggle("is-visible", trackPointerInside && !dragState && !pendingDrag);
};

const addStopAt = (requestedPosition) => {
    flushHistoryGroups();
    const historyBefore = captureHistorySnapshot();
    const position = requestedPosition === undefined ? getInsertionPosition() : requestedPosition;
    insertionPreviewPosition = null;
    const stop = createStop("#FFFFFF", position);
    state.stops.push(stop);
    state.selectedId = stop.id;
    render();
    recordHistory(historyBefore);
    focusStop(stop.id);
};

const removeSelectedStop = () => {
    if (state.stops.length <= 2) return;
    flushHistoryGroups();
    const historyBefore = captureHistorySnapshot();
    const index = state.stops.findIndex((stop) => stop.id === state.selectedId);
    if (index < 0) return;
    const nextSelection = state.stops[index + 1] || state.stops[index - 1];
    state.stops.splice(index, 1);
    state.selectedId = nextSelection.id;
    render();
    recordHistory(historyBefore);
    focusStop(nextSelection.id);
};

const positionFromPointer = (clientX, coarse = false) => {
    const bounds = stopTrack.getBoundingClientRect();
    const position = clamp(0, (clientX - bounds.left) / bounds.width * 100, 100);
    return coarse ? Math.round(position / COARSE_POSITION_STEP) * COARSE_POSITION_STEP : quantizePosition(position);
};

const replaceGradient = (stops, message) => {
    flushHistoryGroups();
    const historyBefore = captureHistorySnapshot();
    state.stops = stops;
    state.selectedId = stops[0].id;
    insertionPreviewPosition = null;
    hoverStopId = null;
    ignoredHoverId = null;
    previewPointer = null;
    hideColorTooltips();
    render();
    recordHistory(historyBefore);
    focusStop(state.selectedId);
    showToast(message);
};

const generateRandomGradient = () => {
    const count = 3 + Math.floor(Math.random() * 10);
    const whiteIndex = Math.floor(Math.random() * count);
    const positions = new Set();
    while (positions.size < count) positions.add(Math.floor(Math.random() * 1001));
    const stops = [...positions].sort((a, b) => a - b).map((position, index) => {
        const hex = index === whiteIndex
            ? "#FFFFFF"
            : `#${Math.floor(Math.random() * 0x1000000).toString(16).padStart(6, "0").toUpperCase()}`;
        return createStop(hex, position / 10);
    });
    replaceGradient(stops, `Сгенерирован градиент из ${count} цветов, включая белый.`);
};

const clearGradient = () => {
    if (!window.confirm("Очистить градиент и вернуть начальные цвета #FFFFFF → #000000?")) return;
    replaceGradient(createDefaultStops(), "Градиент возвращен к состоянию по умолчанию.");
};

$("generateGradient").addEventListener("click", generateRandomGradient);
$("clearGradient").addEventListener("click", clearGradient);
$("addStop").addEventListener("click", () => addStopAt());
$("undoAction").addEventListener("click", undoAction);
$("redoAction").addEventListener("click", redoAction);
$("quantizeStops").addEventListener("click", () => {
    flushHistoryGroups();
    const historyBefore = captureHistorySnapshot();
    state.stops.forEach((stop) => {
        stop.position = Math.round(stop.position);
    });
    render();
    recordHistory(historyBefore);
    showToast("Позиции цветов квантованы с шагом 1%.");
});

stopTrack.addEventListener("pointerover", (event) => {
    const handle = event.target.closest(".stop-handle");
    if (!handle || dragState || ignoredHoverId === handle.dataset.id) return;
    hoverStopId = handle.dataset.id;
    updateIndicators();
});

stopTrack.addEventListener("pointerout", (event) => {
    const handle = event.target.closest(".stop-handle");
    if (!handle || handle.contains(event.relatedTarget)) return;
    if (hoverStopId === handle.dataset.id) hoverStopId = null;
    if (ignoredHoverId === handle.dataset.id) ignoredHoverId = null;
    updateIndicators();
});

stopTrack.addEventListener("pointermove", (event) => {
    if (dragState || pendingDrag || event.target.closest(".stop-handle")) return;
    insertionPreviewPosition = positionFromPointer(event.clientX);
    updateInsertionMarker();
});

stopTrack.addEventListener("pointerenter", () => {
    trackPointerInside = true;
    updateInsertionMarker();
});

stopTrack.addEventListener("pointerleave", () => {
    trackPointerInside = false;
    insertionPreviewPosition = null;
    updateInsertionMarker();
});

stopTrack.addEventListener("pointerdown", (event) => {
    const handle = event.target.closest(".stop-handle");
    if (!handle || event.button !== 0) return;
    event.preventDefault();
    flushHistoryGroups();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    state.selectedId = handle.dataset.id;
    dragHistoryBefore = captureHistorySnapshot();
    hoverStopId = handle.dataset.id;
    ignoredHoverId = null;
    const pending = {
        id: handle.dataset.id,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        timer: null
    };
    pending.timer = setTimeout(() => {
        if (pendingDrag !== pending) return;
        pendingDrag = null;
        dragState = {
            id: pending.id,
            pointerId: pending.pointerId,
            startX: pending.startX,
            startY: pending.startY,
            moved: false
        };
        render();
    }, DRAG_DELAY);
    pendingDrag = pending;
    stopTrack.setPointerCapture(event.pointerId);
    render();
});

stopTrack.addEventListener("pointermove", (event) => {
    if (pendingDrag && pendingDrag.pointerId === event.pointerId) return;
    if (!dragState || dragState.pointerId !== event.pointerId) return;
    if (!dragState.moved) {
        const distance = Math.hypot(event.clientX - dragState.startX, event.clientY - dragState.startY);
        if (distance < DRAG_THRESHOLD) return;
        dragState.moved = true;
    }
    const stop = state.stops.find((item) => item.id === dragState.id);
    if (!stop) return;
    stop.position = positionFromPointer(event.clientX, event.shiftKey);
    queueDragRender();
});

/* Перерисовка во время перетаскивания объединяется в один кадр requestAnimationFrame,
   чтобы каждый pointermove не запускал полный render. */
function queueDragRender() {
    if (dragRenderQueued) return;
    dragRenderQueued = true;
    requestAnimationFrame(() => {
        dragRenderQueued = false;
        render();
    });
}

const finishDrag = (event, cancelled = false) => {
    if (pendingDrag && pendingDrag.pointerId === event.pointerId) {
        const id = pendingDrag.id;
        clearTimeout(pendingDrag.timer);
        pendingDrag = null;
        dragHistoryBefore = null;
        hoverStopId = null;
        ignoredHoverId = id;
        if (stopTrack.hasPointerCapture(event.pointerId)) stopTrack.releasePointerCapture(event.pointerId);
        render();
        focusStop(id);
        return;
    }
    if (!dragState || dragState.pointerId !== event.pointerId) return;
    const id = dragState.id;
    if (!cancelled && dragState.moved) {
        const stop = state.stops.find((item) => item.id === id);
        if (stop) stop.position = positionFromPointer(event.clientX, event.shiftKey);
    }
    if (dragState.moved) recordHistory(dragHistoryBefore);
    dragHistoryBefore = null;
    dragState = null;
    hoverStopId = null;
    ignoredHoverId = id;
    if (stopTrack.hasPointerCapture(event.pointerId)) stopTrack.releasePointerCapture(event.pointerId);
    render();
    focusStop(id);
};

stopTrack.addEventListener("pointerup", (event) => finishDrag(event));
stopTrack.addEventListener("pointercancel", (event) => finishDrag(event, true));
stopTrack.addEventListener("lostpointercapture", (event) => {
    if (pendingDrag && pendingDrag.pointerId === event.pointerId) {
        clearTimeout(pendingDrag.timer);
        ignoredHoverId = pendingDrag.id;
        pendingDrag = null;
        dragHistoryBefore = null;
        hoverStopId = null;
        render();
        return;
    }
    if (dragState && dragState.pointerId === event.pointerId) {
        ignoredHoverId = dragState.id;
        if (dragState.moved) recordHistory(dragHistoryBefore);
        dragHistoryBefore = null;
        dragState = null;
        hoverStopId = null;
        render();
    }
});

stopTrack.addEventListener("keydown", (event) => {
    const handle = event.target.closest(".stop-handle");
    if (!handle) return;
    const stop = state.stops.find((item) => item.id === handle.dataset.id);
    if (!stop) return;
    if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        state.selectedId = stop.id;
        removeSelectedStop();
        return;
    }
    const step = event.shiftKey ? COARSE_POSITION_STEP : POSITION_STEP;
    let position = stop.position;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") position -= step;
    else if (event.key === "ArrowRight" || event.key === "ArrowUp") position += step;
    else if (event.key === "Home") position = 0;
    else if (event.key === "End") position = 100;
    else return;
    event.preventDefault();
    const historyKey = `position:${stop.id}`;
    const historyBefore = historyBeforeForGroup(historyKey);
    stop.position = quantizePosition(position);
    state.selectedId = stop.id;
    render();
    scheduleHistoryGroup(historyKey, historyBefore);
    focusStop(stop.id);
});

stopTrack.addEventListener("click", (event) => {
    const handle = event.target.closest(".stop-handle");
    if (handle) selectStop(handle.dataset.id, true);
});

stopTrack.addEventListener("dblclick", (event) => {
    if (event.target.closest(".stop-handle")) return;
    addStopAt(positionFromPointer(event.clientX));
});

const stopsList = $("stopsList");

stopsList.addEventListener("input", (event) => {
    const input = event.target;
    if (!input.dataset || !input.dataset.field) return;
    const stop = state.stops.find((item) => item.id === input.dataset.id);
    if (!stop) return;
    if (input.dataset.field === "hex") {
        const hex = normalizeHex(input.value);
        if (!hex) {
            input.setAttribute("aria-invalid", "true");
            return;
        }
        const historyKey = `hex:${stop.id}`;
        const historyBefore = historyBeforeForGroup(historyKey);
        stop.hex = hex;
        input.setAttribute("aria-invalid", "false");
        render();
        scheduleHistoryGroup(historyKey, historyBefore);
        return;
    }
    if (input.dataset.field === "color") {
        const historyKey = `hex:${stop.id}`;
        const historyBefore = historyBeforeForGroup(historyKey);
        stop.hex = input.value.toUpperCase();
        render();
        scheduleHistoryGroup(historyKey, historyBefore);
        return;
    }
    if (input.dataset.field === "position") {
        const raw = input.value.trim().replace(",", ".");
        const value = Number(raw);
        if (raw === "" || !Number.isFinite(value) || value < 0 || value > 100) {
            input.setAttribute("aria-invalid", "true");
            return;
        }
        const historyKey = `position:${stop.id}`;
        const historyBefore = historyBeforeForGroup(historyKey);
        stop.position = quantizePosition(value);
        input.setAttribute("aria-invalid", "false");
        render();
        scheduleHistoryGroup(historyKey, historyBefore);
    }
});

const commitListHistory = (input) => {
    if (!input || !input.dataset || !input.dataset.id || !input.dataset.field) return;
    if (input.dataset.field === "hex") commitHistoryGroup(`hex:${input.dataset.id}`);
    if (input.dataset.field === "color") commitHistoryGroup(`hex:${input.dataset.id}`);
    if (input.dataset.field === "position") commitHistoryGroup(`position:${input.dataset.id}`);
};

stopsList.addEventListener("change", (event) => {
    const input = event.target;
    commitListHistory(input);
    if (input.dataset && (input.dataset.field === "hex" || input.dataset.field === "position")) {
        input.removeAttribute("aria-invalid");
        render();
    }
});

stopsList.addEventListener("focusout", (event) => {
    const input = event.target;
    if (!input.dataset || !input.dataset.field) return;
    commitListHistory(input);
    if (input.dataset.field === "position" || input.dataset.field === "hex") {
        input.removeAttribute("aria-invalid");
        render();
    }
});

stopsList.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    const input = event.target;
    if (input.dataset && (input.dataset.field === "position" || input.dataset.field === "hex")) {
        event.preventDefault();
        input.blur();
    }
});

stopsList.addEventListener("click", (event) => {
    const actionButton = event.target.closest("button[data-action]");
    if (actionButton) {
        const id = actionButton.dataset.id;
        if (actionButton.dataset.action === "select") {
            selectStop(id);
        } else if (actionButton.dataset.action === "delete") {
            if (state.stops.length <= 2) return;
            state.selectedId = id;
            removeSelectedStop();
        }
        return;
    }
    if (event.target.closest("input")) return;
    const row = event.target.closest(".stop-list-row");
    if (row) selectStop(row.dataset.id);
});

window.addEventListener("keydown", (event) => {
    const key = event.key.toLowerCase();
    if (event.altKey || (!event.ctrlKey && !event.metaKey)) return;
    if (key === "z" && !event.shiftKey) {
        event.preventDefault();
        undoAction();
    } else if ((key === "z" && event.shiftKey) || (key === "y" && event.ctrlKey && !event.shiftKey)) {
        event.preventDefault();
        redoAction();
    }
});

$("outputTabs").addEventListener("click", (event) => {
    const tab = event.target.closest(".tab");
    if (!tab) return;
    state.activeFormat = tab.dataset.format;
    renderOutput(currentModel);
});

$("outputTabs").addEventListener("keydown", (event) => {
    const tabs = [...document.querySelectorAll(".tab")];
    const currentIndex = tabs.findIndex((tab) => tab.dataset.format === state.activeFormat);
    let nextIndex = currentIndex;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    else return;
    event.preventDefault();
    state.activeFormat = tabs[nextIndex].dataset.format;
    renderOutput(currentModel);
    tabs[nextIndex].focus();
});

$("colorNamesToggle").disabled = !window.ColorNames;
$("colorNamesToggle").addEventListener("change", (event) => {
    showColorNames = event.target.checked;
    renderOutput(currentModel);
});

const showToast = (message, error = false) => {
    const toast = $("toast");
    clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.toggle("is-error", error);
    toast.classList.add("is-visible");
    toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 2600);
};

$("copyOutput").addEventListener("click", async () => {
    let copied = false;
    output.focus();
    output.select();
    try {
        copied = document.execCommand("copy");
    } catch (error) {
        copied = false;
    }
    if (!copied && navigator.clipboard && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(output.value);
            copied = true;
        } catch (error) {
            copied = false;
        }
    }
    if (copied) showToast("Данные скопированы в буфер обмена.");
    else showToast("Не удалось скопировать автоматически. Выделите текст и скопируйте вручную.", true);
});

$("downloadJson").addEventListener("click", () => {
    const text = outputDefinitions[state.activeFormat].data(currentModel).text;
    const blob = new Blob([text], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = state.activeFormat === "jsonShort" ? "oklab-gradient-short.json" : "oklab-gradient.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    showToast("JSON-файл подготовлен к сохранению.");
});

const applyTheme = (theme, save = true) => {
    const dark = theme === "dark";
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    $("themeToggle").setAttribute("aria-pressed", String(dark));
    $("themeToggle").setAttribute("aria-label", dark ? "Включить светлую тему" : "Включить темную тему");
    $("themeLabel").textContent = dark ? "Светлая" : "Темная";
    $("themeColor").setAttribute("content", dark ? "#09090b" : "#f2f3f5");
    if (save) {
        try {
            localStorage.setItem("oklab-gradient-theme", dark ? "dark" : "light");
        } catch (error) {}
    }
};

$("themeToggle").addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
});
applyTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light", false);

const resizeObserver = new ResizeObserver(() => {
    if (currentModel) drawPreview(currentModel);
});
resizeObserver.observe(canvas);
resizeObserver.observe(linearCanvas);
renderHistoryControls();
render();
