/****************************************************************************
 Copyright (c) 2024 Xiamen Yaji Software Co., Ltd.

 http://www.cocos.com

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 copies of the Software, and to permit persons to whom the Software is
 furnished to do so, subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
****************************************************************************/

#include "landscape/Data.h"
#include "math/Vec3.h"
#include <algorithm>
#include <cassert>
#include <cmath>

namespace cc {
namespace landscape {
namespace {

constexpr uint32_t NODE_KEY_COORD_BITS = 28U;
constexpr uint64_t NODE_KEY_COORD_MASK = (1ULL << NODE_KEY_COORD_BITS) - 1ULL;
constexpr uint32_t NODE_KEY_LEVEL_SHIFT = NODE_KEY_COORD_BITS * 2U;

} // namespace

uint64_t makeNodeKey(uint32_t level, uint32_t ix, uint32_t iz) {
    return (static_cast<uint64_t>(level) << NODE_KEY_LEVEL_SHIFT) |
           ((static_cast<uint64_t>(ix) & NODE_KEY_COORD_MASK) << NODE_KEY_COORD_BITS) |
           (static_cast<uint64_t>(iz) & NODE_KEY_COORD_MASK);
}

uint64_t NodeAddress::key() const { return makeNodeKey(level, x, z); }

NodeAddress NodeAddress::fromKey(uint64_t key) {
    return {static_cast<uint32_t>(key >> NODE_KEY_LEVEL_SHIFT),
            static_cast<uint32_t>((key >> NODE_KEY_COORD_BITS) & NODE_KEY_COORD_MASK),
            static_cast<uint32_t>(key & NODE_KEY_COORD_MASK)};
}

NodeAddress NodeAddress::ancestor(uint32_t targetLevel) const {
    assert(targetLevel >= level && targetLevel < config::MAX_LOD_LEVELS);
    const uint32_t shift = targetLevel - level;
    return {targetLevel, x >> shift, z >> shift};
}

NodeAddress NodeAddress::child(uint32_t quadrant) const {
    assert(level > 0 && quadrant < 4);
    return {level - 1, x * 2 + (quadrant & 1U), z * 2 + (quadrant >> 1U)};
}

bool VTGridMapping::operator==(const VTGridMapping &other) const {
    if (cells != other.cells) {
        return false;
    }
    if (pages.size() != other.pages.size()) {
        return false;
    }
    return std::equal(pages.begin(), pages.end(), other.pages.begin(), [](VTPageAddress left, VTPageAddress right) {
        return left.key() == right.key();
    });
}

void VTPageSources::appendTo(ccstd::vector<NodeAddress> &output) const {
    // Return each input once, in sampling order. Base-precision normal entries
    // share one tile, which may also provide the splat data.
    const auto append = [&output](NodeAddress source) {
        const auto key = source.key();
        const auto duplicate = std::find_if(output.begin(), output.end(), [key](NodeAddress entry) {
            return entry.key() == key;
        });
        if (duplicate == output.end()) {
            output.push_back(source);
        }
    };
    append(splat);
    for (const auto source : normals) {
        append(source);
    }
}

bool LandscapeData::valid() const {
    return sectorsX > 0U && sectorsZ > 0U && maxTileLevel < config::MAX_LOD_LEVELS &&
           static_cast<uint64_t>(sectorsX) * sectorsZ <= config::MAX_SECTOR_COUNT &&
           minTileLevel <= maxTileLevel && sectorSize > 0.0F &&
           std::scalbn(1.0F, std::ilogb(sectorSize)) == sectorSize &&
           heightScale > 0.0F;
}

uint32_t LandscapeData::nodesPerSectorSide(uint32_t level) const {
    return maxTileLevel < config::MAX_LOD_LEVELS && level <= maxTileLevel
        ? 1U << (maxTileLevel - level) : 0U;
}

float LandscapeData::nodeSize(uint32_t level) const {
    const uint32_t side = nodesPerSectorSide(level);
    return side != 0U ? sectorSize / static_cast<float>(side) : 0.0F;
}

bool LandscapeData::contains(LandscapePoint position) const {
    return position.x >= 0 && position.z >= 0 && position.x <= width() && position.z <= depth();
}

NodeAddress LandscapeData::nodeAtClamped(uint32_t level, LandscapePoint position) const {
    assert(nodesX(level) > 0 && nodesZ(level) > 0 && sectorSize > 0);
    const float size = nodeSize(level);
    return {level,
        static_cast<uint32_t>(std::clamp(std::floor(position.x / size), 0.0F, float(nodesX(level) - 1U))),
        static_cast<uint32_t>(std::clamp(std::floor(position.z / size), 0.0F, float(nodesZ(level) - 1U)))};
}

LandscapeRegion LandscapeData::nodeRegion(NodeAddress address) const {
    const float size = nodeSize(address.level);
    return {address.x * size, address.z * size, size};
}

VTPageLayout::VTPageLayout(float sectorSize)
: _sectorSize(sectorSize) {
    assert(sectorSize > 0 && std::scalbn(1.0F, std::ilogb(sectorSize)) == sectorSize);
    _rootLevel = static_cast<uint32_t>(std::clamp(std::ilogb(sectorSize), 0, 27));
}

uint32_t VTPageLayout::levelForDistance(float distance) const {
    // Start with the sector page and refine while the next level meets the
    // requested size. Most mapping queries are for distant, coarse pages.
    uint32_t level = _rootLevel;
    float nextSize = _sectorSize * 0.5F;
    const float target = distance * 0.5F;
    while (level > 0 && nextSize >= target) {
        --level;
        nextSize *= 0.5F;
    }
    return level;
}

namespace {

struct GridMapper {
    // Block coordinates and both sizes are measured in grid cells.
    struct Block {
        uint32_t x;
        uint32_t z;
        uint32_t size;

        std::array<Block, 4> children() const {
            const auto half = size / 2;
            return {{{x, z, half}, {x + half, z, half}, {x, z + half, half}, {x + half, z + half, half}}};
        }
    };

    struct Page {
        VTPageAddress address;
        uint32_t size;
    };

    const VTPageLayout &layout;
    const Vec3 &camera;
    float step;
    int32_t cellLevel;
    float dy;
    VTGridMapping &result;
    std::array<uint8_t, config::MAX_LOD_LEVELS + VTGridMapping::SIDE_BITS> lastPageByShift{};

    // NOLINTNEXTLINE(misc-no-recursion) -- Each split halves the side, at most SIDE_BITS times.
    void fill(Block block) {
        for (const auto child : block.children()) {
            const auto page = selectPage(child);
            if (page.size < child.size) {
                fill(child);
            } else {
                const auto index = findOrAddPage(page.address);
                fillCells(child, index);
            }
        }
    }

    Page selectPage(Block block) const {
        const auto [x, z, size] = block;
        const float dx = std::max({x * step - camera.x, camera.x - (x + size) * step, 0.0F});
        const float dz = std::max({z * step - camera.z, camera.z - (z + size) * step, 0.0F});
        const auto desired = layout.levelForDistance(std::sqrt(dx * dx + dy * dy + dz * dz));
        // Odd cells need at least a 2x2 page to cover vertex morphing.
        const int32_t minShift = (x | z) & 1U;
        const auto shift = std::max(static_cast<int32_t>(desired) - cellLevel, minShift);
        return {{static_cast<uint32_t>(cellLevel + shift), x >> shift, z >> shift}, 1U << shift};
    }

    uint8_t findOrAddPage(VTPageAddress page) {
        auto &pages = result.pages;
        // Depth-first traversal finishes each aligned page before visiting its peers.
        auto &index = lastPageByShift[static_cast<int32_t>(page.level) - cellLevel];
        if (pages.empty() || pages[index].key() != page.key()) {
            index = static_cast<uint8_t>(pages.size());
            pages.push_back(page);
        }
        return index;
    }

    void fillCells(Block block, uint8_t index) {
        // Leaves never overlap and cells already start at page 0.
        if (index == 0) {
            return;
        }
        constexpr auto width = VTGridMapping::SIDE;
        auto offset = (block.z % width) * width + block.x % width;
        for (uint32_t row = 0; row < block.size; ++row, offset += width) {
            std::fill_n(result.cells.begin() + offset, block.size, index);
        }
    }
};

} // namespace

VTGridMapping VTPageLayout::buildGridMapping(const LandscapeData &data, NodeAddress node, float minY, float maxY, const Vec3 &camera) const {
    assert(data.sectorSize == _sectorSize && node.level <= data.maxTileLevel);
    assert(node.x < data.nodesX(node.level) && node.z < data.nodesZ(node.level));
    constexpr auto width = VTGridMapping::SIDE;
    const float step = data.nodeSize(node.level) / width;
    const int32_t nodeDepth = data.maxTileLevel - node.level;
    const int32_t cellDepth = nodeDepth + VTGridMapping::SIDE_BITS;
    const int32_t cellLevel = static_cast<int32_t>(_rootLevel) - cellDepth;
    const float dy = std::max({minY - camera.y, camera.y - maxY, 0.0F});
    VTGridMapping result;
    GridMapper mapper{*this, camera, step, cellLevel, dy, result};
    mapper.fill({node.x * width, node.z * width, width});
    return result;
}

} // namespace landscape
} // namespace cc
