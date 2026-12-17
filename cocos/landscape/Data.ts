// Copyright (c) 2026 Xiamen Yaji Software Co., Ltd.
import type { Vec3 } from '../core/math';
import { Vec4 } from '../core/math';
import { assert } from '../core/platform/debug';
import * as config from './Config';

export interface LandscapePoint {
    x: number;
    z: number;
}

export interface HeightRange {
    minY: number;
    maxY: number;
}

export interface LandscapeRegion extends LandscapePoint {
    size: number;
}

export interface LandscapeBounds {
    region: LandscapeRegion;
    heightRange: HeightRange;
}

// Grid instance parameters shared by terrain and displaced decals.
export class LandscapeGridParams {
    public grid = new Vec4(); // landscape-local XZ origin, size, geometry LOD
    public tile = new Vec4(); // source tile XZ origin, size, texture array layer
    public mapping = new Vec4(); // Local table slot, packed 2-bit neighbor relations per edge, unused ZW.
}

// CPU query samples retain padded RGB normals. Splat is decoded uint16;
// native stores the same host-order values in a byte vector.
export interface LandscapeQueryTile {
    height: Uint8Array;
    splat: Uint16Array;
    normal: Uint8Array;
}

// Null reports load failure; generation checks discard cancelled completions.
export type LandscapeQueryCompletion = (tile: LandscapeQueryTile | null) => void;

export class LandscapeDebugData {
    public wireframe = false;
    public lodColor = false;
    public showRanges = false;
    public showBox = false;
    public showVTAtlas = false;
    public heightBlendEnabled = true;
    public refineFarDetail = true;
    public decal3DEnabled = true;
    public triplanarEnabled = true;
    public physicsWireframe = false;
    public showCliff = false;
}

// Native keys occupy 64 bits. Decimal components preserve the entire address
// without JS bitwise truncation or relying on integers beyond Number's precision.
export type NodeKey = string;

export function makeNodeKey (level: number, x: number, z: number): NodeKey {
    return `${level}:${x}:${z}`;
}

export class NodeAddress {
    public level: number;
    public x: number;
    public z: number;

    constructor (level = 0, x = 0, z = 0) {
        this.level = level;
        this.x = x;
        this.z = z;
    }

    public key (): NodeKey {
        return makeNodeKey(this.level, this.x, this.z);
    }

    public static fromKey (key: NodeKey): NodeAddress {
        const [level, x, z] = key.split(':').map(Number);
        return new NodeAddress(level, x, z);
    }

    public ancestor (level: number): NodeAddress {
        const scale = 2 ** (level - this.level);
        return new NodeAddress(level, Math.floor(this.x / scale), Math.floor(this.z / scale));
    }

    public child (quadrant: number): NodeAddress {
        assert(this.level > 0 && quadrant >= 0 && quadrant < 4);
        return new NodeAddress(this.level - 1, this.x * 2 + (quadrant & 1), this.z * 2 + (quadrant >> 1));
    }
}

export class QuadNode {
    public level: number;
    public ix: number;
    public iz: number;
    public minY: number;
    public maxY: number;

    constructor (level = 0, ix = 0, iz = 0, minY = 0, maxY = 0) {
        this.level = level;
        this.ix = ix;
        this.iz = iz;
        this.minY = minY;
        this.maxY = maxY;
    }

    public address (): NodeAddress {
        return new NodeAddress(this.level, this.ix, this.iz);
    }
}

export class VTPageAddress {
    public level: number;
    public x: number;
    public z: number;

    constructor (level = 0, x = 0, z = 0) {
        this.level = level;
        this.x = x;
        this.z = z;
    }

    public key (): NodeKey {
        return makeNodeKey(this.level, this.x, this.z);
    }
}

export interface ReadonlyVTGridMapping {
    readonly cells: ArrayLike<number>;
    readonly pages: readonly Readonly<VTPageAddress>[];
}

export class VTGridMapping implements ReadonlyVTGridMapping {
    public static readonly SIDE_BITS = 4;
    public static readonly SIDE = 1 << VTGridMapping.SIDE_BITS;
    public static readonly CELL_COUNT = VTGridMapping.SIDE * VTGridMapping.SIDE;
    public readonly cells = new Uint8Array(VTGridMapping.CELL_COUNT);
    public pages: VTPageAddress[] = [];

    public static equals (a: ReadonlyVTGridMapping, b: ReadonlyVTGridMapping): boolean {
        for (let i = 0; i < a.cells.length; ++i) {
            if (a.cells[i] !== b.cells[i]) {
                return false;
            }
        }
        if (a.pages.length !== b.pages.length) {
            return false;
        }
        return a.pages.every((page, i) => page.key() === b.pages[i].key());
    }
}

export class VTPageSources {
    public splat = new NodeAddress();
    public normals: NodeAddress[] = Array.from({ length: config.VT_NORMAL_SOURCE_COUNT }, () => new NodeAddress());
    // Side projections sample the padded height data of the splat source.
    public triplanar = false;

    public appendTo (output: NodeAddress[]): void {
        for (const source of [this.splat, ...this.normals]) {
            if (!output.some((entry) => entry.key() === source.key())) {
                output.push(source);
            }
        }
    }
}

export class LandscapeData {
    public sectorsX = 0;
    public sectorsZ = 0;
    public maxTileLevel = 0; // Coarsest source tile level; also the sector root level.
    public minTileLevel = 0; // Finest source tile level; finer geometry nodes sample ancestor tiles.
    public sectorSize = 0; // Positive power of two.
    public heightScale = 0;
    public heightBias = 0;

    public width (): number {
        return this.sectorSize * this.sectorsX;
    }
    public depth (): number {
        return this.sectorSize * this.sectorsZ;
    }
    public minHeight (): number {
        return this.heightBias;
    }
    public maxHeight (): number {
        return this.heightBias + this.heightScale;
    }

    public valid (): boolean {
        return Number.isInteger(this.sectorsX) && Number.isInteger(this.sectorsZ)
            && this.sectorsX > 0 && this.sectorsZ > 0
            && Number.isInteger(this.maxTileLevel) && this.maxTileLevel >= 0 && this.maxTileLevel < config.MAX_LOD_LEVELS
            && this.sectorsX * this.sectorsZ <= config.MAX_SECTOR_COUNT
            && Number.isInteger(this.minTileLevel) && this.minTileLevel >= 0 && this.minTileLevel <= this.maxTileLevel
            && this.sectorSize > 0 && 2 ** Math.floor(Math.log2(this.sectorSize)) === this.sectorSize
            && this.heightScale > 0;
    }

    public nodesPerSectorSide (level: number): number {
        return level >= 0 && level <= this.maxTileLevel && this.maxTileLevel < config.MAX_LOD_LEVELS ? 2 ** (this.maxTileLevel - level) : 0;
    }

    public nodeSize (level: number): number {
        const side = this.nodesPerSectorSide(level);
        return side !== 0 ? this.sectorSize / side : 0;
    }

    public nodesX (level: number): number {
        return this.sectorsX * this.nodesPerSectorSide(level);
    }
    public nodesZ (level: number): number {
        return this.sectorsZ * this.nodesPerSectorSide(level);
    }

    public contains (position: LandscapePoint): boolean {
        return position.x >= 0 && position.z >= 0 && position.x <= this.width() && position.z <= this.depth();
    }

    public nodeAtClamped (level: number, position: LandscapePoint): NodeAddress {
        const size = this.nodeSize(level);
        return new NodeAddress(
            level,
            Math.min(Math.max(Math.floor(position.x / size), 0), this.nodesX(level) - 1),
            Math.min(Math.max(Math.floor(position.z / size), 0), this.nodesZ(level) - 1),
        );
    }

    public nodeRegion (address: NodeAddress): LandscapeRegion {
        const size = this.nodeSize(address.level);
        return { x: address.x * size, z: address.z * size, size };
    }
}

export class VTPageLayout {
    private readonly _rootLevel: number;

    private readonly _sectorSize: number;

    constructor (_sectorSize = 1) {
        this._sectorSize = _sectorSize;
        this._rootLevel = Math.min(27, Math.max(0, Math.floor(Math.log2(_sectorSize))));
    }

    public rootLevel (): number {
        return this._rootLevel;
    }

    public pageSize (level: number): number {
        return level <= this._rootLevel ? this._sectorSize / 2 ** (this._rootLevel - level) : 0;
    }

    public levelForDistance (distance: number): number {
        let level = this._rootLevel;
        let nextSize = this._sectorSize * 0.5;
        const target = distance * 0.5;
        while (level > 0 && nextSize >= target) {
            --level;
            nextSize *= 0.5;
        }
        return level;
    }

    public pageRegion (page: VTPageAddress): LandscapeRegion {
        const size = this.pageSize(page.level);
        return { x: page.x * size, z: page.z * size, size };
    }

    public buildGridMapping (data: LandscapeData, node: NodeAddress, minY: number, maxY: number, camera: Readonly<Vec3>): VTGridMapping {
        const result = new VTGridMapping();
        const { cells, pages } = result;
        const width = VTGridMapping.SIDE;
        const step = data.nodeSize(node.level) / width;
        const nodeDepth = data.maxTileLevel - node.level;
        const cellDepth = nodeDepth + VTGridMapping.SIDE_BITS;
        const cellLevel = this._rootLevel - cellDepth;
        const dy = Math.max(minY - camera.y, camera.y - maxY, 0);

        const selectPageShift = (x: number, z: number, size: number): number => {
            const dx = Math.max(x * step - camera.x, camera.x - (x + size) * step, 0);
            const dz = Math.max(z * step - camera.z, camera.z - (z + size) * step, 0);
            const desired = this.levelForDistance(Math.sqrt(dx * dx + dy * dy + dz * dz));
            // Odd cells need at least a 2x2 page to cover vertex morphing.
            return Math.max(desired - cellLevel, (x | z) & 1);
        };

        // Depth-first traversal finishes each aligned page before visiting its peers.
        const lastPageByShift: number[] = [];
        const findOrAddPage = (shift: number, x: number, z: number): number => {
            let index = lastPageByShift[shift];
            if (index === undefined || pages[index].x !== x || pages[index].z !== z) {
                index = pages.length;
                lastPageByShift[shift] = index;
                pages.push(new VTPageAddress(cellLevel + shift, x, z));
            }
            return index;
        };

        const fillCells = (x: number, z: number, size: number, index: number): void => {
            // Leaves never overlap and cells already start at page 0.
            if (index === 0) {
                return;
            }
            let offset = (z % width) * width + x % width;
            for (let row = 0; row < size; ++row, offset += width) {
                cells.fill(index, offset, offset + size);
            }
        };

        const fill = (left: number, top: number, size: number): void => {
            const half = size / 2;
            for (let q = 0; q < 4; ++q) {
                const x = left + (q & 1) * half;
                const z = top + (q >> 1) * half;
                const shift = selectPageShift(x, z, half);
                if ((1 << shift) < half) {
                    fill(x, z, half);
                } else {
                    const index = findOrAddPage(shift, x >> shift, z >> shift);
                    fillCells(x, z, half, index);
                }
            }
        };
        fill(node.x * width, node.z * width, width);
        return result;
    }
}
