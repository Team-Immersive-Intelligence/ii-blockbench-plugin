/* global UVEditor */

// Each frame stores the origin, right axis and down axis of an unrotated cube face.
const FACE_FRAMES = {
    north: [[1, 1, 0], [-1, 0, 0], [0, -1, 0]],
    east: [[1, 1, 1], [0, 0, -1], [0, -1, 0]],
    south: [[0, 1, 1], [1, 0, 0], [0, -1, 0]],
    west: [[0, 1, 0], [0, 0, 1], [0, -1, 0]],
    up: [[0, 1, 0], [1, 0, 0], [0, 0, 1]],
    down: [[0, 0, 1], [1, 0, 0], [0, 0, -1]]
};
const CORNERS = [[0, 0], [1, 0], [0, 1], [1, 1]];
const EPSILON = 1e-8;
let faceCentricUVLayoutAction = null;

function selectedFace() {
    if (!Project || Cube.selected.length !== 1 || Outliner.selected.length !== 1) return null;
    const cube = Cube.selected[0], faces = UVEditor.getSelectedFaces(cube);
    return faces.length === 1 && FACE_FRAMES[faces[0]] ? {cube, key: faces[0]} : null;
}

function uvCorners(uv, rotation) {
    let corners = [[uv[0], uv[1]], [uv[2], uv[1]], [uv[0], uv[3]], [uv[2], uv[3]]];
    for (let angle = 0; angle < rotation; angle += 90) {
        corners = [corners[2], corners[0], corners[3], corners[1]];
    }
    return corners;
}

/** Encode UV corners as a rectangle with rotation and signed extents. */
function encodeUV(corners, preferredRotation) {
    for (let turn = 0; turn < 2; turn++) {
        const rotation = (preferredRotation + turn * 90) % 360;
        let unrotated = corners;
        for (let angle = 0; angle < rotation; angle += 90) {
            unrotated = [unrotated[1], unrotated[3], unrotated[0], unrotated[2]];
        }
        const uv = [...unrotated[0], ...unrotated[3]];
        if (!uv.every(Number.isFinite)) throw new Error('The UV layout contains an invalid coordinate.');
        const encoded = uvCorners(uv, rotation);
        if (encoded.every((point, index) => point.every((value, axis) => Math.abs(value - corners[index][axis]) <= EPSILON))) {
            return {uv, rotation};
        }
    }
    throw new Error('The UV layout cannot be stored as cube face rectangles.');
}

/** Plan inward side strips and a mirrored back face around the selected UV. */
export function planFaceCentricUVLayout(cube, key) {
    const anchor = cube.faces[key], frame = FACE_FRAMES[key];
    if (!anchor || !frame || anchor.texture === null) throw new Error('Select one cube face with a texture or a blank material.');
    if (!Array.isArray(anchor.uv) || anchor.uv.length !== 4 || !anchor.uv.every(Number.isFinite)
        || Math.abs(anchor.uv[2] - anchor.uv[0]) <= EPSILON || Math.abs(anchor.uv[3] - anchor.uv[1]) <= EPSILON) {
        throw new Error('The selected face must have a UV rectangle with non-zero width and height.');
    }
    const rotation = ((Number(anchor.rotation) || 0) % 360 + 360) % 360;
    if (rotation % 90 !== 0) throw new Error('The selected face rotation must be a multiple of 90 degrees.');
    const dimensions = cube.size().map((size, axis) => Math.abs((size + 2 * cube.inflate) * (cube.stretch?.[axis] ?? 1)));
    const uAxis = frame[1].findIndex(Boolean), vAxis = frame[2].findIndex(Boolean), depthAxis = 3 - uAxis - vAxis;
    if (!dimensions.every(Number.isFinite) || dimensions[uAxis] <= EPSILON || dimensions[vAxis] <= EPSILON) {
        throw new Error('The selected face must have non-zero cube dimensions.');
    }
    const uv = uvCorners(anchor.uv, rotation);
    const deltaU = uv[1].map((value, axis) => value - uv[0][axis]);
    const deltaV = uv[2].map((value, axis) => value - uv[0][axis]);
    const layout = {};
    for (const [direction, target] of Object.entries(FACE_FRAMES)) {
        if (direction === key) continue;
        const targetDepthAxis = 3 - target[1].findIndex(Boolean) - target[2].findIndex(Boolean);
        const corners = CORNERS.map(([right, down]) => {
            const point = target[0].map((value, axis) => value + right * target[1][axis] + down * target[2][axis]);
            let u = point.reduce((sum, value, axis) => sum + (value - frame[0][axis]) * frame[1][axis], 0);
            let v = point.reduce((sum, value, axis) => sum + (value - frame[0][axis]) * frame[2][axis], 0);
            const depth = Math.abs(point[depthAxis] - frame[0][depthAxis]) * dimensions[depthAxis];
            // Fold each side towards the interior of its shared anchor edge.
            if (targetDepthAxis === uAxis) u += (1 - 2 * u) * depth / dimensions[uAxis];
            if (targetDepthAxis === vAxis) v += (1 - 2 * v) * depth / dimensions[vAxis];
            return uv[0].map((value, axis) => value + u * deltaU[axis] + v * deltaV[axis]);
        });
        // Normal projection mirrors the opposite face as viewed from outside.
        layout[direction] = encodeUV(corners, rotation);
    }
    return layout;
}

function applyFaceCentricUVLayout() {
    const selection = selectedFace();
    if (!selection) return;
    const {cube, key} = selection;
    let editing = false;
    try {
        const layout = planFaceCentricUVLayout(cube, key), texture = cube.faces[key].texture;
        Undo.initEdit({elements: [cube], uv_only: true});
        editing = true;
        cube.setUVMode(false);
        cube.autouv = 0;
        Object.entries(layout).forEach(([direction, mapping]) => {
            const face = cube.faces[direction];
            face.uv.splice(0, 4, ...mapping.uv);
            face.rotation = mapping.rotation;
            if (face.texture !== null) face.texture = texture;
        });
        Canvas.updateView({elements: [cube], element_aspects: {faces: true, uv: true}});
        UVEditor.loadData();
        Undo.finishEdit('Face-Centric UV Layout');
        editing = false;
    } catch (error) {
        if (editing) Undo.cancelEdit();
        Blockbench.showMessageBox({title: 'Face-Centric UV Layout', message: error.message, icon: 'error'});
    }
}

/** Register the face-centric UV action for action search and custom shortcuts. */
export function registerFaceCentricUVLayoutAction() {
    unregisterFaceCentricUVLayoutAction();
    faceCentricUVLayoutAction = new Action('ii_face_centric_uv_layout', {
        name: 'Face-Centric UV Layout', icon: 'center_focus_strong', category: 'uv',
        description: 'Keep the selected face UV, mirror the back face and fold side strips inwards using cube dimensions.',
        condition: {
            modes: ['edit'], features: ['uv_rotation'],
            method: () => !!selectedFace() && (!Format.box_uv || Format.optional_box_uv)
        },
        click: applyFaceCentricUVLayout
    });
    return faceCentricUVLayoutAction;
}

/** Remove the face-centric UV action when the plugin unloads. */
export function unregisterFaceCentricUVLayoutAction() {
    faceCentricUVLayoutAction?.delete();
    faceCentricUVLayoutAction = null;
}
