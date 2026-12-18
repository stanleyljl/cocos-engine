import { deflateSync } from 'zlib';
import downloader from '../../cocos/asset/asset-manager/downloader';
import { LandscapeAsset } from '../../cocos/landscape/Asset';
import { decodeLandscapeHeight, parseLandscapeHeightLayout, LandscapeHeightGrid, LandscapeHeightLoader } from '../../cocos/landscape/landscape-height-data';
import { captureErrors } from '../utils/log-capture';

function manifest () {
    return {
        sectorCount: [1, 1],
        maxTileLevel: 0,
        minTileLevel: 0,
        sectorSize: 16,
        heightScale: 20,
        heightBias: -5,
        levels: [{ heightRange: [[0, 65535]] }],
        files: { 'materials/color.png': '.lsraw0', 'materials/normal.png': '.lsraw1', 'decal/color.png': '.lsraw2', 'decal/normal.png': '.lsraw3', 'decal/height.png': '.lsraw4' },
        materialLibrary: {
            resolution: 4,
            dir: 'materials',
            layers: [{ name: 'soil', albedoHeight: 'color.png', normalRoughnessAO: 'normal.png', tileSize: 0.25, globalColorInfluence: 0.5 }],
        },
        decalLibrary: {
            resolution: 4,
            nearDistance: 2,
            farDistance: 8,
            layers: [{ albedoAlpha: 'decal/color.png', normalRoughnessAO: 'decal/normal.png', height: 'decal/height.png', heightScale: 0, detailMaterials: [0, 0] }],
        },
        decals: [{ x: 1, z: 2, size: 1, layer: 0 }],
    };
}

afterEach(() => jest.restoreAllMocks());

test.each([8, 32])('rejects a %i m L0 node before publishing the landscape', async (sectorSize) => {
    const document = { ...manifest(), sectorSize };
    jest.spyOn(downloader, '_downloadJson').mockImplementation((_url, _options, complete) => complete(null, document));
    const errors = captureErrors();
    const asset = new LandscapeAsset();
    expect(await asset.load('https://example.test/data/terrain.lsmanifest')).toBe(false);
    expect(asset.data().valid()).toBe(false);
    errors.stop();
    asset.destroy();
});

test('maximum decal height follows successful loads and survives rejected replacements', async () => {
    const populated = manifest();
    const layer = populated.decalLibrary.layers[0];
    Object.assign(layer, { detailMaterials: undefined });
    populated.decalLibrary.layers = [0.5, 2, 1].map((heightScale) => ({ ...layer, heightScale }));
    let document: object = populated;
    jest.spyOn(downloader, '_downloadJson').mockImplementation((_url, _options, complete) => complete(null, document));
    const asset = new LandscapeAsset();
    const url = 'https://example.test/data/terrain.lsmanifest';
    expect(await asset.load(url)).toBe(true);
    expect(asset.maxDecalHeight()).toBe(2);

    const rejected = manifest();
    rejected.decals[0].layer = 1;
    document = rejected;
    const errors = captureErrors();
    expect(await asset.load(url)).toBe(false);
    expect(asset.maxDecalHeight()).toBe(2);
    errors.stop();

    const lower = manifest();
    Object.assign(lower.decalLibrary.layers[0], { detailMaterials: undefined });
    lower.decalLibrary.layers[0].heightScale = 0.25;
    document = lower;
    expect(await asset.load(url)).toBe(true);
    expect(asset.maxDecalHeight()).toBe(0.25);

    const { decalLibrary, decals, ...withoutDecals } = manifest();
    document = withoutDecals;
    expect(await asset.load(url)).toBe(true);
    expect(asset.maxDecalHeight()).toBe(0);
    asset.destroy();
});

test.each([undefined, [], [[0]], [[0, 1, 2]], [['bad', 65535]]].map((heightRange) => ({ heightRange })))('invalid height range prevents publication (%j)', async ({ heightRange }) => {
    const document = manifest();
    Object.assign(document.levels[0], { heightRange });
    jest.spyOn(downloader, '_downloadJson').mockImplementation((_url, _options, complete) => complete(null, document));
    const errors = captureErrors();
    const asset = new LandscapeAsset();
    expect(await asset.load('https://example.test/data/terrain.lsmanifest')).toBe(false);
    expect(asset.data().valid()).toBe(false);
    expect(asset.heightRanges()).toEqual([]);
    errors.stop();
    asset.destroy();
});

test('all manifest sections commit together with imported paths, query suffixes and material references', async () => {
    jest.spyOn(downloader, '_downloadJson').mockImplementation((_url, _options, complete) => complete(null, manifest()));
    const asset = new LandscapeAsset();
    expect(await asset.load('https://example.test/data/terrain.lsmanifest?v=3')).toBe(true);
    expect(asset.data().width()).toBe(16);
    expect(asset.heightRanges()).toEqual([[{ minY: -5, maxY: 15 }]]);
    expect(asset.materialResolution()).toBe(4);
    expect(asset.materialLayers()[0]).toMatchObject({ id: 0, tileSize: 0.25, globalColorInfluence: 0.5, albedoHeight: 'https://example.test/data/terrain.lsraw0?v=3' });
    expect(asset.decalLayers()[0]).toMatchObject({ detailMaterial0: 0, detailMaterial1: 0, modulateColor: false, height: 'https://example.test/data/terrain.lsraw4?v=3' });
    expect(asset.decals()).toEqual([{ x: 1, z: 2, size: 1, layer: 0 }]);
    expect([asset.decalResolution(), asset.decalNearDistance(), asset.decalFarDistance()]).toEqual([4, 2, 8]);
    asset.destroy();
});

test('height ranges use global row order within each level across non-square sectors', async () => {
    const document = manifest();
    document.sectorCount = [2, 3];
    document.maxTileLevel = 1;
    document.sectorSize = 32;
    document.heightScale = 65535;
    document.heightBias = -5;
    document.levels = [
        { heightRange: Array.from({ length: 24 }, (_, index) => [index * 2, index * 2 + 1]) },
        { heightRange: Array.from({ length: 6 }, (_, index) => [100 + index * 2, 101 + index * 2]) },
    ];
    jest.spyOn(downloader, '_downloadJson').mockImplementation((_url, _options, complete) => complete(null, document));
    const asset = new LandscapeAsset();
    expect(await asset.load('https://example.test/data/terrain.json')).toBe(true);
    expect(asset.heightRanges().map((level) => level.length)).toEqual([24, 6]);
    for (let level = 0; level <= 1; ++level) {
        const width = asset.data().nodesX(level);
        for (let z = 0; z < asset.data().nodesZ(level); ++z) {
            for (let x = 0; x < width; ++x) {
                const minY = (level === 0 ? 0 : 100) + (z * width + x) * 2 - 5;
                expect(asset.getHeightRange(level, x, z)).toEqual({ minY, maxY: minY + 1 });
            }
        }
        expect(asset.getHeightRange(level, width, 0)).toBeUndefined();
        expect(asset.getHeightRange(level, 0, asset.data().nodesZ(level))).toBeUndefined();
    }
    expect(asset.getHeightRange(-1, 0, 0)).toBeUndefined();
    expect(asset.getHeightRange(2, 0, 0)).toBeUndefined();
    expect(asset.getHeightRange(0, -1, 0)).toBeUndefined();
    asset.destroy();
});

test('source manifests retain relative paths and optional decal defaults', async () => {
    const { decalLibrary, decals, ...document } = manifest();
    jest.spyOn(downloader, '_downloadJson').mockImplementation((_url, _options, complete) => complete(null, document));
    const asset = new LandscapeAsset();
    expect(await asset.load('https://example.test/data/terrain.json')).toBe(true);
    expect(asset.materialLayers()[0].albedoHeight).toBe('https://example.test/data/materials/color.png');
    expect(asset.decalLayers()).toEqual([]);
    expect(asset.decals()).toEqual([]);
    expect([asset.decalResolution(), asset.decalNearDistance(), asset.decalFarDistance()]).toEqual([1, 12, 40]);
    asset.destroy();
});

test('a rejected late section does not publish partially parsed asset data', async () => {
    const document = manifest();
    document.decals[0].layer = 1;
    jest.spyOn(downloader, '_downloadJson').mockImplementation((_url, _options, complete) => complete(null, document));
    const errors = captureErrors();
    const asset = new LandscapeAsset();
    expect(await asset.load('https://example.test/data/terrain.lsmanifest')).toBe(false);
    expect(asset.loadingFailed()).toBe(true);
    expect(asset.data().valid()).toBe(false);
    expect(asset.materialLayers()).toEqual([]);
    expect(asset.decalLayers()).toEqual([]);
    expect(asset.heightRanges()).toEqual([]);
    expect(errors.captured).toHaveLength(1);
    errors.stop();
    asset.destroy();
});

test('a cancelled manifest load cannot publish its completed parse', async () => {
    let complete!: (error: Error | null, value: object) => void;
    jest.spyOn(downloader, '_downloadJson').mockImplementation((_url, _options, callback) => {
        complete = callback;
    });
    const asset = new LandscapeAsset();
    const pending = asset.load('https://example.test/data/terrain.lsmanifest');
    asset.destroy();
    complete(null, manifest());
    expect(await pending).toBe(false);
    expect(asset.data().valid()).toBe(false);
    expect(asset.materialLayers()).toEqual([]);
});

describe('Landscape height data', () => {
    test('height grid keeps world rectangles, local origins and tile indices distinct', () => {
        const grid = new LandscapeHeightGrid({ resolution: 3, tilesX: 4, tilesZ: 2, tileSize: 2,
            heightScale: 100, heightBias: -20, level: 0, files: {} });
        const origin = { x: -14, z: 28 };
        // Translated, non-square terrain: world [-14,-6] x [28,32].
        const exact = grid.worldBoundsToTiles({ minX: -12, minZ: 28, maxX: -10, maxZ: 30 }, origin);
        expect(exact).toEqual({ beginX: 1, beginZ: 0, endX: 2, endZ: 1 });
        expect(grid.tilesToWorldBounds(exact, origin)).toEqual({ minX: -12, minZ: 28, maxX: -10, maxZ: 30 });
        expect(grid.contains(exact)).toBe(true);
        // A tiny extension across an edge needs the adjacent tile.
        expect(grid.worldBoundsToTiles({ minX: -12.001, minZ: 28, maxX: -9.999, maxZ: 30 }, origin))
            .toEqual({ beginX: 0, beginZ: 0, endX: 3, endZ: 1 });
        const outside = grid.worldBoundsToTiles({ minX: -15, minZ: 27, maxX: -5, maxZ: 33 }, origin);
        expect(grid.contains(outside)).toBe(false);
        const clipped = grid.clip(outside);
        expect(clipped).toEqual({ beginX: 0, beginZ: 0, endX: 4, endZ: 2 });
        expect(grid.tilesToWorldBounds(clipped, origin)).toEqual({ minX: -14, minZ: 28, maxX: -6, maxZ: 32 });
        const beyond = grid.clip(grid.worldBoundsToTiles({ minX: -6, minZ: 28, maxX: -4, maxZ: 30 }, origin));
        expect(grid.contains(beyond)).toBe(false);
        for (let z = 0; z < 2; ++z) for (let x = 0; x < 4; ++x) {
            expect(grid.tileAtKey(grid.tileKey(x, z))).toEqual({ x, z });
            expect(grid.tileLocalOrigin(x, z)).toEqual({ x: x * 2, z: z * 2 });
        }
    });

    function png (filter: number, expected = [0, 1, 255, 256, 32767, 32768, 40000, 65534, 65535]) {
        const resolution = Math.sqrt(expected.length);
        const stride = resolution * 2;
        const pixels = Buffer.alloc(resolution * stride);
        expected.forEach((v, i) => pixels.writeUInt16BE(v, i * 2));
        const scan = Buffer.alloc((stride + 1) * resolution);
        for (let row = 0; row < resolution; ++row) {
            scan[row * (stride + 1)] = filter;
            for (let col = 0; col < stride; ++col) {
                const at = row * stride + col;
                const a = col >= 2 ? pixels[at - 2] : 0;
                const b = row ? pixels[at - stride] : 0;
                const c = row && col >= 2 ? pixels[at - stride - 2] : 0;
                const p = a + b - c; const distances = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
                const pred = filter === 1 ? a : filter === 2 ? b : filter === 3 ? Math.floor((a + b) / 2)
                    : filter === 4 ? [a, b, c][distances.indexOf(Math.min(...distances))] : 0;
                scan[row * (stride + 1) + col + 1] = (pixels[at] - pred) & 255;
            }
        }
        function chunk (name: string, data: Uint8Array) {
            const result = Buffer.alloc(data.length + 12);
            result.writeUInt32BE(data.length);
            result.write(name, 4);
            result.set(data, 8);
            return result;
        }
        const header = Buffer.alloc(13); header.writeUInt32BE(resolution); header.writeUInt32BE(resolution, 4); header[8] = 16;
        const packed = deflateSync(scan); const split = Math.floor(packed.length / 2);
        const file = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
            chunk('IDAT', packed.subarray(0, split)), chunk('IDAT', packed.subarray(split)), chunk('IEND', Buffer.alloc(0))]);
        return { buffer: file.buffer.slice(file.byteOffset, file.byteOffset + file.length), expected };
    }

    test.each([0, 1, 2, 3, 4])('16-bit PNG filter %i preserves low bits and signed-boundary samples', filter => {
        const fixture = png(filter);
        expect([...decodeLandscapeHeight(fixture.buffer, 3)]).toEqual(fixture.expected);
        expect(() => decodeLandscapeHeight(fixture.buffer, 129)).toThrow();
        expect(() => decodeLandscapeHeight(fixture.buffer.slice(0, -12), 3)).toThrow();
    });

    test('finest tile layout and imported URLs retain content hash and query', async () => {
        const manifest = { sectorCount: [2, 2], maxTileLevel: 7, minTileLevel: 3,
            sectorSize: 2048, heightScale: 3000, heightBias: 0, files: { 'nodes/L3/h_0_0.png': '.lsraw000042' } };
        const layout = parseLandscapeHeightLayout(manifest);
        expect([layout.tilesX, layout.tilesZ, layout.tileSize, layout.resolution]).toEqual([32, 32, 128, 129]);
        layout.resolution = 3;
        const expected = png(4).expected;
        const padded = Array(11 * 11).fill(12345);
        for (let z = 0; z < 3; ++z) {
            for (let x = 0; x < 3; ++x) {
                padded[(z + 4) * 11 + x + 4] = expected[z * 3 + x];
            }
        }
        const fixture = png(4, padded);
        const load = jest.spyOn(downloader, '_downloadArrayBuffer').mockImplementation((url, options, done) => {
            done(null, fixture.buffer); return null as any;
        });
        const samples = await new LandscapeHeightLoader().loadTile('/assets/aa/uuid.hash.lsmanifest?v=1', layout, 0, 0);
        expect([...samples]).toEqual(expected);
        expect(load.mock.calls[0][0]).toBe('/assets/aa/uuid.hash.lsraw000042?v=1');
        expect(() => parseLandscapeHeightLayout({ ...manifest, heightScale: 0 })).toThrow();
        expect(() => parseLandscapeHeightLayout({ ...manifest, maxTileLevel: 6 })).toThrow('1 m L0 cells');
    });

    test('sector limit applies to the total, including narrow landscapes', () => {
        const manifest = { maxTileLevel: 3, minTileLevel: 3, sectorSize: 128, heightScale: 1, heightBias: 0, files: {} };
        for (const sectorCount of [[8, 8], [64, 1], [1, 64]]) {
            expect(() => parseLandscapeHeightLayout({ ...manifest, sectorCount })).not.toThrow();
        }
        for (const sectorCount of [[65, 1], [1, 65], [9, 8], [65536, 65536]]) {
            expect(() => parseLandscapeHeightLayout({ ...manifest, sectorCount })).toThrow('sector count must not exceed 64');
        }
    });

    test('physics hole mask reads bit15 at cell minimum corners from the finest splat', async () => {
        const fixture = png(4, [0xffff, 0x7fff, 0xffff, 0, 0x8000, 0xffff, 0xffff, 0xffff, 0xffff]);
        const layout = { resolution: 3, tilesX: 1, tilesZ: 1, tileSize: 2, heightScale: 1, heightBias: 0,
            level: 3, files: { 'nodes/L3/s_0_0.png': '.lsraw000007' } };
        const load = jest.spyOn(downloader, '_downloadArrayBuffer').mockImplementation((url, options, done) => {
            done(null, fixture.buffer); return null as any;
        });
        const holes = await new LandscapeHeightLoader().loadHoles('/assets/id.hash.lsmanifest', layout, 0, 0);
        expect([...holes]).toEqual([1, 0, 0, 1]); // Boundary vertices do not create extra cells.
        expect(load.mock.calls[0][0]).toBe('/assets/id.hash.lsraw000007');
    });
});
