// Run with Creator's Electron in ELECTRON_RUN_AS_NODE=1 mode:
// CocosCreator.exe effect_compile_test.cjs <Creator resources/app.asar> <engine root>
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

async function main() {
    const [editor, engine] = process.argv.slice(2);
    if (!editor || !engine) throw new Error('Expected editor app.asar and engine root');
    const editorRequire = createRequire(path.join(editor, 'index.js'));
    // The editor's offline engine bundle probes browser capabilities at import.
    const { JSDOM } = require(path.join(engine, 'node_modules/jsdom'));
    const { window } = new JSDOM('<div id="GameDiv"><canvas id="GameCanvas"></canvas></div>', { url: 'http://localhost/' });
    window.HTMLCanvasElement.prototype.getContext = () => null;
    window.HTMLCanvasElement.prototype.toDataURL = () => '';
    Object.assign(global, { window, document: window.document, navigator: window.navigator });
    Object.assign(global, { cc: {}, CC_EDITOR: false, CC_DEV: false, CC_TEST: false });
    await editorRequire('cc/preload').default({
        root: engine, editorExtensions: false, requiredModules: ['cc/editor/offline-mappings'],
    });
    const compiler = require(path.join(editor,
        'modules/engine-extensions/extensions/engine-extends/static/effect-compiler'));
    compiler.options.throwOnError = true;
    compiler.options.skipParserTest = false;
    compiler.options.chunkSearchFn = (names) => {
        for (const name of names) {
            const file = path.join(engine, 'editor/assets/chunks', `${name}.chunk`);
            if (fs.existsSync(file)) return { name, content: fs.readFileSync(file, 'utf8') };
        }
        return {};
    };
    const dependencies = JSON.parse(fs.readFileSync(path.join(engine, 'cc.config.json'), 'utf8'))
        .features.landscape.dependentAssets;
    const read = file => fs.readFileSync(path.join(engine, file), 'utf8');
    const configs = ['cocos/landscape/Config.ts', 'native/cocos/landscape/Config.h'];
    const checkConfig = (label, count, key, files = configs) => {
        for (const file of files) {
            const source = read(file);
            const value = source.match(new RegExp(`\\b${key}\\s*=\\s*(\\d+(?:\\.\\d+)?)F?\\s*;`));
            if (!value || Number(value[1]) !== count) {
                throw new Error(`${label} (${count}) must match ${key} in ${file}`);
            }
        }
        return count;
    };
    const macro = (source, field) => {
        const value = source.match(new RegExp(`^\\s*#define\\s+LANDSCAPE_${field}\\s+(\\d+(?:\\.\\d+)?)\\s*$`, 'm'));
        if (!value) throw new Error(`Missing numeric macro LANDSCAPE_${field}`);
        return Number(value[1]);
    };
    const checkMacro = (name, source, field, key = field, files = configs) =>
        checkConfig(`${name}.LANDSCAPE_${field}`, macro(source, field), key, files);
    const terrain = read('editor/assets/chunks/landscape/terrain-height.chunk');
    const surface = read('editor/assets/chunks/landscape/rvt-surface.chunk');
    checkMacro('terrain-height', terrain, 'CELLS_PER_NODE_SIDE');
    checkConfig('rvt-surface.log2(VT_GRID_SIDE)', Math.log2(macro(surface, 'VT_GRID_SIDE')), 'SIDE_BITS',
        ['cocos/landscape/Data.ts', 'native/cocos/landscape/Data.h']);
    for (const key of ['VT_PAGE_INTERIOR', 'VT_PAGE_BORDER', 'VT_MIP_LEVELS', 'VT_CLIFF_FLAG']) {
        checkMacro('rvt-surface', surface, key);
    }
    // Effect reflection needs literal array sizes. Check the compiled layout on both backends.
    const checkCapacity = (effect, member, key) => {
        const block = effect.shaders[0].blocks.find(b => b.name === 'Constants');
        const count = block.members.find(m => m.name === member).count;
        return checkConfig(`${effect.name}.${member}`, count, key);
    };
    const effectNames = new Set();
    for (const name of ['builtin-landscape', 'builtin-landscape-decal', 'builtin-landscape-vt-compose', 'builtin-landscape-vt-mip', 'builtin-landscape-vt-compress']) {
        const source = fs.readFileSync(path.join(engine, 'editor/assets/effects/landscape', `${name}.effect`), 'utf8');
        const effect = compiler.buildEffect(`landscape/${name}`, source);
        if (!effect || !effect.shaders.length) throw new Error(`No shaders produced for ${name}`);
        const isSurface = name === 'builtin-landscape' || name === 'builtin-landscape-decal';
        if (isSurface || name === 'builtin-landscape-vt-compose') {
            checkMacro(name, source, 'TILE_RESOLUTION', 'SOURCE_TILE_RESOLUTION');
            checkMacro(name, source, 'HEIGHT_BORDER', 'SOURCE_HEIGHT_BORDER');
        }
        if (isSurface) {
            if (name === 'builtin-landscape-decal') checkMacro(name, source, 'DECAL_CELLS_PER_SIDE');
            const levels = checkCapacity(effect, 'lodMorph', 'MAX_LOD_LEVELS');
            if (macro(source, 'MAX_LOD_LEVELS') !== levels) {
                throw new Error(`${name}: LOD loop bound must match lodMorph[${levels}]`);
            }
        } else if (name === 'builtin-landscape-vt-compose') {
            checkMacro(name, source, 'NORMAL_BORDER', 'SOURCE_NORMAL_BORDER');
            checkMacro(name, source, 'VT_PAGE_INTERIOR');
            checkMacro(name, source, 'VT_PAGE_BORDER');
            checkMacro(name, source, 'TRIPLANAR_START_NORMAL_Y');
            checkMacro(name, source, 'TRIPLANAR_FULL_NORMAL_Y');
            checkConfig('normal source grid area', macro(source, 'NORMAL_SOURCE_SIDE') ** 2, 'VT_NORMAL_SOURCE_COUNT');
            checkCapacity(effect, 'materialParams', 'MATERIAL_LIBRARY_MAX');
            checkCapacity(effect, 'decalRegions', 'DECAL_INSTANCE_MAX');
            checkCapacity(effect, 'decalLayerParams', 'DECAL_LIBRARY_MAX');
        } else if (name === 'builtin-landscape-vt-compress') {
            for (const key of ['COMPRESSION_GROUP_SIDE', 'ASTC_BLOCK_SIDE']) {
                checkMacro(name, source, key, key, ['native/cocos/landscape/VTPageStages.cpp']);
            }
        }
        effectNames.add(effect.name);
        const meta = JSON.parse(fs.readFileSync(path.join(engine,
            'editor/assets/effects/landscape', `${name}.effect.meta`), 'utf8'));
        if (!dependencies.includes(meta.uuid)) throw new Error(`${name} is missing from Landscape build dependencies`);
        if (process.env.LANDSCAPE_EFFECT_OUTPUT) {
            fs.mkdirSync(process.env.LANDSCAPE_EFFECT_OUTPUT, { recursive: true });
            fs.writeFileSync(path.join(process.env.LANDSCAPE_EFFECT_OUTPUT, `${name}.json`), JSON.stringify(effect));
        }
        console.log(`PASS: ${name}, ${effect.shaders.length} shader programs`);
    }
    // Moving builtin effects changes their runtime names, even when UUIDs stay fixed.
    for (const file of ['Renderer.cpp', 'VTRenderer.cpp', 'VTPageStages.cpp', 'DecalRenderer.cpp']) {
        const source = fs.readFileSync(path.join(engine, 'native/cocos/landscape', file), 'utf8');
        for (const match of source.matchAll(/"(landscape\/builtin-landscape[^"\s]*)"/g)) {
            if (!effectNames.has(match[1])) throw new Error(`${file} references missing effect ${match[1]}`);
        }
    }
    console.log('PASS: native effect names and builtin build dependencies');
}
main().catch((error) => { console.error(error.message || error); process.exitCode = 1; });
