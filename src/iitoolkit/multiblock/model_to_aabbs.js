/* global THREE */
import {blockKey, toPreviewBounds} from './multiblock_data';

const BLOCK_SIZE = 16;
const SHALLOW_SLANT_HEIGHT = 6 * BLOCK_SIZE;
const EPSILON = 1e-5;
const AXES = [0, 1, 2];
const subtract = (a, b) => a.map((value, axis) => value - b[axis]);
const dot = (a, b) => a.reduce((sum, value, axis) => sum + value * b[axis], 0);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const pointKey = point => point.map(value => Math.round(value / EPSILON)).join(',');
const edgeKey = (a, b) => [pointKey(a), pointKey(b)].sort().join(';');

function boundsOf(points) {
    const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    points.forEach(point => AXES.forEach(axis => {
        bounds[axis] = Math.min(bounds[axis], point[axis]);
        bounds[axis + 3] = Math.max(bounds[axis + 3], point[axis]);
    }));
    return bounds;
}

function triangle(points) {
    if (!points.every(point => point?.length === 3 && point.every(Number.isFinite))) return null;
    const normal = cross(subtract(points[1], points[0]), subtract(points[2], points[0]));
    const length = Math.hypot(...normal);
    if (length < EPSILON * EPSILON) return null;
    return {points, normal: normal.map(value => value / length), bounds: boundsOf(points)};
}

function sourceEnabled(element) {
    for (let node = element; node && typeof node === 'object'; node = node.parent) {
        if (node.visibility === false || node.export === false) return false;
    }
    return true;
}

/** Collect cube and mesh surfaces in the multiblock grid coordinate system. */
export function collectModelGeometry(data) {
    const root = Project.model_3d;
    if (!root) throw new Error('The model preview is not ready.');
    root.updateMatrixWorld(true);
    const sources = [];
    for (const element of Outliner.elements) {
        if (!['cube', 'mesh'].includes(element.type) || !sourceEnabled(element)) continue;
        const object = element.mesh;
        if (!object) throw new Error(`The preview for '${element.name}' is not ready.`);
        object.updateMatrixWorld(true);
        const transform = point => {
            const value = root.worldToLocal(object.localToWorld(new THREE.Vector3().fromArray(point)));
            return [-value.x - data.translation[0], value.y - data.translation[1], value.z - data.translation[2]];
        };
        const faces = [];
        if (element.type === 'mesh') {
            for (const face of Object.values(element.faces)) {
                if (face.texture === null) continue;
                const keys = face.getSortedVertices();
                if (keys.length < 3) continue;
                const points = keys.map(key => element.vertices[key]).map(point => point && transform(point));
                for (let i = 1; i < points.length - 1; i++) faces.push(triangle([points[0], points[i], points[i + 1]]));
            }
        } else {
            const geometry = object.geometry;
            const positions = geometry?.getAttribute('position');
            if (!positions) throw new Error(`The geometry for '${element.name}' is not ready.`);
            const vertices = Array.from({length: positions.count}, (_, index) =>
                transform([positions.getX(index), positions.getY(index), positions.getZ(index)]));
            // Cube collision volumes also include faces with disabled textures.
            for (let face = 0; face < positions.count; face += 4) {
                for (const indices of [[0, 2, 1], [2, 3, 1]]) {
                    faces.push(triangle(indices.map(index => vertices[face + index])));
                }
            }
        }
        if (faces.some(Boolean)) sources.push(faces.filter(Boolean));
    }
    return sources;
}

/** Separate surfaces that do not share an edge, including unwelded OBJ seams. */
function componentsOf(triangles) {
    const parents = triangles.map((_, index) => index), edges = new Map();
    const find = index => {
        while (parents[index] !== index) {
            parents[index] = parents[parents[index]];
            index = parents[index];
        }
        return index;
    };
    triangles.forEach((face, index) => face.points.forEach((point, corner) => {
        const key = edgeKey(point, face.points[(corner + 1) % 3]);
        if (edges.has(key)) parents[find(index)] = find(edges.get(key));
        else edges.set(key, index);
    }));
    const groups = new Map();
    triangles.forEach((face, index) => {
        const key = find(index);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(face);
    });
    return [...groups.values()];
}

function isClosed(triangles) {
    const edges = new Map();
    triangles.forEach(face => face.points.forEach((point, corner) => {
        const key = edgeKey(point, face.points[(corner + 1) % 3]);
        edges.set(key, (edges.get(key) || 0) + 1);
    }));
    return [...edges.values()].every(count => count === 2);
}

/** Measure each connected plane before replacing a short slant with its envelope. */
function slantEnvelopes(triangles) {
    const planes = new Map();
    triangles.forEach(face => {
        if (face.normal.filter(value => Math.abs(value) > EPSILON).length < 2) return;
        const sign = face.normal.find(value => Math.abs(value) > EPSILON) < 0 ? -1 : 1;
        const normal = face.normal.map(value => value * sign);
        const key = [...normal, dot(normal, face.points[0])].map(value => Math.round(value / EPSILON)).join(',');
        if (!planes.has(key)) planes.set(key, []);
        planes.get(key).push(face);
    });
    const envelopes = [];
    planes.forEach(faces => componentsOf(faces).forEach(patch => {
        const bounds = boundsOf(patch.flatMap(face => face.points));
        if (bounds[4] - bounds[1] < SHALLOW_SLANT_HEIGHT - EPSILON) envelopes.push(bounds);
    }));
    return envelopes;
}

function intersects(a, b) {
    return AXES.every(axis => a[axis] <= b[axis + 3] && a[axis + 3] >= b[axis]);
}

/** Index triangles to limit cell and ray queries to nearby surfaces. */
function buildTree(triangles) {
    const bounds = triangles.reduce((result, face) => union(result, face.bounds), triangles[0].bounds);
    if (triangles.length <= 8) return {bounds, triangles};
    const spans = AXES.map(axis => bounds[axis + 3] - bounds[axis]);
    const axis = spans.indexOf(Math.max(...spans));
    triangles.sort((a, b) => a.bounds[axis] + a.bounds[axis + 3] - b.bounds[axis] - b.bounds[axis + 3]);
    const middle = Math.floor(triangles.length / 2);
    return {bounds, left: buildTree(triangles.slice(0, middle)), right: buildTree(triangles.slice(middle))};
}

function cellTriangles(tree, bounds, callback) {
    if (!intersects(tree.bounds, bounds)) return;
    if (tree.triangles) tree.triangles.forEach(face => { if (intersects(face.bounds, bounds)) callback(face); });
    else {
        cellTriangles(tree.left, bounds, callback);
        cellTriangles(tree.right, bounds, callback);
    }
}

/** Clip a triangle against all six cell planes. */
function clipTriangle(face, bounds) {
    let polygon = face.points;
    for (let plane = 0; plane < 6 && polygon.length; plane++) {
        const axis = plane % 3, side = plane < 3 ? 1 : -1, limit = bounds[plane];
        const clipped = [];
        polygon.forEach((point, index) => {
            const next = polygon[(index + 1) % polygon.length];
            const distance = side * (point[axis] - limit), nextDistance = side * (next[axis] - limit);
            if (distance >= 0) clipped.push(point);
            if ((distance >= 0) !== (nextDistance >= 0)) {
                const fraction = distance / (distance - nextDistance);
                const intersection = point.map((value, coordinate) => value + fraction * (next[coordinate] - value));
                intersection[axis] = limit;
                clipped.push(intersection);
            }
        });
        polygon = clipped;
    }
    return polygon;
}

const RAY = [1, 0.3713906763541037, 0.5297315471796477];

function rayIntersects(bounds, point) {
    let near = EPSILON, far = Infinity;
    for (const axis of AXES) {
        near = Math.max(near, (bounds[axis] - point[axis]) / RAY[axis]);
        far = Math.min(far, (bounds[axis + 3] - point[axis]) / RAY[axis]);
        if (near > far) return false;
    }
    return true;
}

function rayTriangles(tree, point, callback) {
    if (!rayIntersects(tree.bounds, point)) return;
    if (tree.triangles) tree.triangles.forEach(callback);
    else {
        rayTriangles(tree.left, point, callback);
        rayTriangles(tree.right, point, callback);
    }
}

/** Use ray parity to include cells and corners inside a closed surface. */
function containsPoint(tree, point) {
    const hits = [];
    rayTriangles(tree, point, face => {
        const [a, b, c] = face.points, e1 = subtract(b, a), e2 = subtract(c, a);
        const h = cross(RAY, e2), determinant = dot(e1, h);
        if (Math.abs(determinant) < EPSILON * EPSILON) return;
        const offset = subtract(point, a), u = dot(offset, h) / determinant;
        if (u < -1e-9 || u > 1 + 1e-9) return;
        const q = cross(offset, e1), v = dot(RAY, q) / determinant;
        if (v < -1e-9 || u + v > 1 + 1e-9) return;
        const distance = dot(e2, q) / determinant;
        if (distance > EPSILON) hits.push(distance);
    });
    hits.sort((a, b) => a - b);
    return hits.filter((value, index) => !index || value - hits[index - 1] > EPSILON).length % 2 === 1;
}

function cellBounds(position) {
    const from = position.map(value => value * BLOCK_SIZE);
    return [...from, ...from.map(value => value + BLOCK_SIZE)];
}

function cornersOf(bounds) {
    return Array.from({length: 8}, (_, corner) => AXES.map(axis => bounds[axis + (corner & (1 << axis) ? 3 : 0)]));
}

function localBounds(bounds, position) {
    return bounds.map((value, index) => {
        const local = Math.max(0, Math.min(BLOCK_SIZE, value - position[index % 3] * BLOCK_SIZE));
        const nearest = Math.round(local / EPSILON);
        if (Math.abs(local - nearest * EPSILON) < EPSILON * 0.01) return nearest * EPSILON;
        return (index < 3 ? Math.floor(local / EPSILON) : Math.ceil(local / EPSILON)) * EPSILON;
    });
}

function union(a, b) {
    return a.map((value, index) => index < 3 ? Math.min(value, b[index]) : Math.max(value, b[index]));
}

/** Merge boxes only when their union adds no empty volume. */
function mergeBoxes(boxes) {
    boxes = [...new Map(boxes.map(bounds => [bounds.join(','), bounds])).values()];
    let changed = true;
    while (changed) {
        changed = false;
        outer: for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
            const a = boxes[i], b = boxes[j];
            const contains = (first, second) => AXES.every(axis => first[axis] <= second[axis] && first[axis + 3] >= second[axis + 3]);
            if (contains(a, b) || contains(b, a) || AXES.some(axis =>
                a[axis] <= b[axis + 3] && b[axis] <= a[axis + 3]
                && AXES.filter(other => other !== axis).every(other => a[other] === b[other] && a[other + 3] === b[other + 3]))) {
                boxes[i] = union(a, b);
                boxes.splice(j, 1);
                changed = true;
                break outer;
            }
        }
    }
    return boxes;
}

/** Plan block-local AABB presets without changing project data. */
export async function mapModelGeometry(sources, data, options = {}) {
    const cells = new Map();
    const components = sources.flatMap(componentsOf);
    let lastYield = Date.now(), completed = 0, clipped = false;
    for (const triangles of components) {
        if (options.cancelled?.()) return null;
        const bounds = boundsOf(triangles.flatMap(face => face.points));
        const first = AXES.map(axis => Math.max(0, Math.floor(bounds[axis] / BLOCK_SIZE)));
        const last = AXES.map(axis => Math.min(data.size[axis] - 1,
            Math.max(Math.floor(bounds[axis] / BLOCK_SIZE), Math.ceil(bounds[axis + 3] / BLOCK_SIZE) - 1)));
        clipped = clipped || AXES.some(axis => bounds[axis] < -EPSILON || bounds[axis + 3] > data.size[axis] * BLOCK_SIZE + EPSILON);
        const closed = isClosed(triangles), envelopes = slantEnvelopes(triangles), cornerCache = new Map();
        const tree = buildTree(triangles.slice());
        const inside = point => {
            const key = point.join(',');
            if (!cornerCache.has(key)) cornerCache.set(key, containsPoint(tree, point));
            return cornerCache.get(key);
        };
        for (let y = first[1]; y <= last[1]; y++) for (let z = first[2]; z <= last[2]; z++) for (let x = first[0]; x <= last[0]; x++) {
            if (Date.now() - lastYield > 16) {
                options.progress?.(completed / Math.max(1, components.length));
                await new Promise(resolve => setTimeout(resolve, 0));
                if (options.cancelled?.()) return null;
                lastYield = Date.now();
            }
            const position = [x, y, z], cell = cellBounds(position), points = [];
            cellTriangles(tree, cell, face => points.push(...clipTriangle(face, cell)));
            if (closed) cornersOf(cell).forEach(point => { if (inside(point)) points.push(point); });
            envelopes.forEach(envelope => {
                if (intersects(envelope, cell)) {
                    points.push(AXES.map(axis => Math.max(envelope[axis], cell[axis])),
                        AXES.map(axis => Math.min(envelope[axis + 3], cell[axis + 3])));
                }
            });
            if (!points.length) continue;
            const local = localBounds(boundsOf(points), position);
            if (AXES.some(axis => local[axis + 3] - local[axis] <= EPSILON)) continue;
            const key = blockKey(position);
            if (!cells.has(key)) cells.set(key, []);
            cells.get(key).push(toPreviewBounds(local).map(value => Number(value.toFixed(5))));
        }
        completed++;
    }
    const presets = new Map(), bounds = {}, positions = {};
    for (const [key, boxes] of cells) {
        if (Date.now() - lastYield > 16) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (options.cancelled?.()) return null;
            lastYield = Date.now();
        }
        positions[key] = mergeBoxes(boxes).map(box => {
            // Equal sizes at different local offsets require separate presets.
            const signature = box.map(value => Math.round(value / EPSILON)).join(',');
            if (!presets.has(signature)) {
                const name = `model_aabb_${presets.size + 1}`;
                presets.set(signature, name);
                bounds[name] = box.map(value => Number(value.toFixed(5)));
            }
            return presets.get(signature);
        });
    }
    options.progress?.(1);
    return options.cancelled?.() ? null : {bounds, positions, clipped};
}
