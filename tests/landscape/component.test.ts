import * as constants from 'internal:constants';
import { Texture2D } from '../../cocos/asset/assets';
import { CCClass, System, SystemPriority } from '../../cocos/core';
import { director, DirectorEvent } from '../../cocos/game/director';
import { Landscape, LandscapeDebugData, LandscapeHoleMode } from '../../cocos/landscape';
import { Component } from '../../cocos/scene-graph/component';
import { ComponentScheduler } from '../../cocos/scene-graph/component-scheduler';
import { Node } from '../../cocos/scene-graph/node';
import { deserialize } from '../../cocos/serialization/deserialize';

function createRuntime (initialized = true) {
    return {
        setAssetPath: jest.fn(),
        setHoleMode: jest.fn(),
        setDebugData: jest.fn(),
        setGlobalColorMap: jest.fn(),
        setGlobalColorStrength: jest.fn(),
        setCastShadow: jest.fn(),
        setReceiveShadow: jest.fn(),
        onEnable: jest.fn(() => constants.JSB ? initialized : Promise.resolve(initialized)),
        onDisable: jest.fn(),
        destroy: jest.fn(),
        isInitialized: jest.fn(() => initialized),
        addQuerySource: jest.fn(() => 1),
        removeQuerySource: jest.fn(),
        update: jest.fn(),
        drawDebugBounds: jest.fn(),
    };
}

describe('Landscape debug data', () => {
    test.each([undefined, true, false])('diagnostics honor the startup override %s without changing visual controls', (enabled) => {
        const previous = globalThis.CC_LANDSCAPE_DEBUG;
        try {
            globalThis.CC_LANDSCAPE_DEBUG = enabled;
            jest.isolateModules(() => {
                const config = require('../../cocos/landscape/Config');
                expect(config.LANDSCAPE_DEBUG).toBe(enabled ?? true);
            });
            expect(new LandscapeDebugData().triplanarEnabled).toBe(true);
            expect(new LandscapeDebugData().showCliff).toBe(false);
            expect(new LandscapeDebugData().heightBlendEnabled).toBe(true);
        } finally {
            globalThis.CC_LANDSCAPE_DEBUG = previous;
        }
    });

    test.each(['en', 'zh'])('all visible Landscape properties have matching Inspector tooltips in %s', (language) => {
        const catalog = { ENGINE: require(`../../editor/i18n/${language}/localization.js`) };
        const inherited = new Set((Component as unknown as { __props__: string[] }).__props__);
        const groups = [
            { type: Landscape, name: 'Landscape', count: 9 },
            { type: LandscapeDebugData, name: 'LandscapeDebugData', count: 9 },
        ];
        for (const { type, name, count } of groups) {
            const attributes = CCClass.Attr.getClassAttrs(type);
            const properties = (type as unknown as { __props__: string[] }).__props__.filter(property => (
                !inherited.has(property) && attributes[`${property}$_$visible`] !== false
            ));
            expect(properties).toHaveLength(count);
            for (const property of properties) {
                const tooltip = attributes[`${property}$_$tooltip`] as string;
                expect(tooltip).toBe(`i18n:ENGINE.classes.cc.${name}.properties.${property}.tooltip`);
                const text = tooltip.slice('i18n:'.length).split('.').reduce((value, key) => value?.[key], catalog);
                expect(typeof text).toBe('string');
                expect(text).not.toBe('');
                expect(text).not.toMatch(/^(i18n:|ENGINE\.)/);
                const displayName = attributes[`${property}$_$displayName`] as string | undefined;
                if (displayName?.startsWith('i18n:')) {
                    const label = displayName.slice('i18n:'.length).split('.').reduce((value, key) => value?.[key], catalog);
                    expect(typeof label).toBe('string');
                    expect(label).not.toBe('');
                }
            }
        }
    });

    test('hole mode defaults to Fast, serializes and immediately updates native', () => {
        const terrain = new Landscape();
        expect(terrain.holeMode).toBe(LandscapeHoleMode.Fast);
        const native = { setHoleMode: jest.fn() };
        (terrain as any)._runtime = native;
        terrain.holeMode = LandscapeHoleMode.HighQuality;
        expect(native.setHoleMode).toHaveBeenLastCalledWith(1);
        const loaded = deserialize({ __type__: 'cc.Landscape', _holeMode: 1 }) as Landscape;
        expect(loaded.holeMode).toBe(LandscapeHoleMode.HighQuality);
    });

    test('nested scene data preserves all switches and component properties', () => {
        const data = new LandscapeDebugData();
        for (const key of Object.keys(data) as (keyof LandscapeDebugData)[]) data[key] = !data[key];
        const terrain = deserialize({
            __type__: 'cc.Landscape', _enabled: false, _lodQualityScale: 2,
            _debugData: { __type__: 'cc.LandscapeDebugData', ...data },
        }) as Landscape;
        expect(terrain.debugData).toBeInstanceOf(LandscapeDebugData);
        expect(terrain.debugData).toEqual(data);
        expect(terrain.enabled).toBe(false);
        expect(terrain.lodQualityScale).toBe(2);
    });

    test('debug data objects do not share defaults', () => {
        const first = deserialize({
            __type__: 'cc.Landscape',
            _debugData: { __type__: 'cc.LandscapeDebugData', wireframe: false, heightBlendEnabled: false },
        }) as Landscape;
        const second = new Landscape();
        expect(first.debugData.wireframe).toBe(false);
        expect(first.debugData.heightBlendEnabled).toBe(false);
        first.debugData.triplanarEnabled = false;
        expect(second.debugData.triplanarEnabled).toBe(true);
        expect(second.debugData.heightBlendEnabled).toBe(true);
    });

    test('only the aggregate debug data is serialized on the component', () => {
        const properties = (Landscape as unknown as { __values__: string[] }).__values__;
        expect(properties).toContain('_debugData');
        for (const key of Object.keys(new LandscapeDebugData())) {
            expect(properties).not.toContain(key);
            expect(Object.getOwnPropertyDescriptor(Landscape.prototype, key)).toBeUndefined();
            const hidden = key === 'showVTAtlas' || key === 'physicsWireframe';
            expect(CCClass.Attr.getClassAttrs(LandscapeDebugData)[`${key}$_$visible`] === false).toBe(hidden);
        }
    });

    test('nested edits synchronize only on changes, including during warmup and re-enable', () => {
        const terrain = new Landscape();
        terrain.node = new Node();
        const submitted: LandscapeDebugData[] = [];
        terrain.queryCacheCapacity = 16;
        const native = createRuntime();
        native.setDebugData.mockImplementation((data: LandscapeDebugData) => submitted.push({ ...data }));
        const internal = terrain as unknown as { _runtime: typeof native; _beforeDraw(): void };
        internal._runtime = native;
        terrain.debugData.wireframe = true;
        terrain.debugData.heightBlendEnabled = false;
        terrain.onEnable();
        expect(native.onEnable).toHaveBeenLastCalledWith(terrain.node, terrain.lodQualityScale, 16);
        expect(native.setGlobalColorMap).toHaveBeenLastCalledWith(null);
        expect(submitted).toHaveLength(1);
        expect(submitted[0].wireframe).toBe(true);
        expect(submitted[0].heightBlendEnabled).toBe(false);
        terrain.update();
        terrain.update();
        expect(submitted).toHaveLength(1);

        native.isInitialized.mockReturnValue(false);
        native.update.mockClear();
        terrain.debugData.refineFarDetail = false;
        terrain.debugData.showBox = true;
        terrain.debugData.showRanges = true;
        terrain.update();
        expect(submitted).toHaveLength(2);
        expect(submitted[1].refineFarDetail).toBe(false);
        expect(submitted[1].showRanges).toBe(true);
        expect(native.update).not.toHaveBeenCalled();

        native.isInitialized.mockReturnValue(true);
        terrain.debugData.wireframe = true;
        terrain.debugData.showRanges = false;
        terrain.update();
        expect(submitted).toHaveLength(3);
        expect(submitted[2].wireframe).toBe(true);
        expect(submitted[2].showRanges).toBe(false);
        expect(native.drawDebugBounds).not.toHaveBeenCalled();
        internal._beforeDraw();
        expect(native.drawDebugBounds).toHaveBeenCalledTimes(1);
        expect(native.setDebugData.mock.invocationCallOrder[2]).toBeLessThan(native.update.mock.invocationCallOrder[0]);
        terrain.onDisable();
        terrain.onEnable();
        expect(native.onEnable).toHaveBeenLastCalledWith(terrain.node, terrain.lodQualityScale, 16);
        expect(submitted).toHaveLength(4);
        expect(submitted[3]).toEqual(submitted[2]);
        terrain.onDisable();
        terrain.node.destroy();
    });

    test('every debug switch detects both transitions and equal replacements do not resubmit', () => {
        const terrain = new Landscape();
        const native = { setDebugData: jest.fn(), isInitialized: jest.fn(() => false) };
        const internal = terrain as unknown as { _runtime: typeof native; _beforeDraw(): void };
        internal._runtime = native;
        terrain.update();
        for (const key of Object.keys(terrain.debugData) as (keyof LandscapeDebugData)[]) {
            for (let transition = 0; transition < 2; ++transition) {
                native.setDebugData.mockClear();
                terrain.debugData[key] = !terrain.debugData[key];
                terrain.update();
                expect(native.setDebugData).toHaveBeenCalledTimes(1);
                terrain.update();
                expect(native.setDebugData).toHaveBeenCalledTimes(1);
            }
        }
        native.setDebugData.mockClear();
        terrain.debugData = new LandscapeDebugData();
        expect(native.setDebugData).not.toHaveBeenCalled();
        const replacement = new LandscapeDebugData();
        replacement.wireframe = true;
        terrain.debugData = replacement;
        expect(native.setDebugData).toHaveBeenCalledTimes(1);
        terrain.update();
        expect(native.setDebugData).toHaveBeenCalledTimes(1);
    });

    test('optional global color map can be assigned and cleared; strength stays bounded', () => {
        const terrain = new Landscape();
        const native = { setGlobalColorMap: jest.fn(), setGlobalColorStrength: jest.fn() };
        (terrain as unknown as { _runtime: typeof native })._runtime = native;
        expect(terrain.globalColorMap).toBeNull();
        const texture = new Texture2D();
        terrain.globalColorMap = texture;
        expect(terrain.globalColorMap).toBe(texture);
        expect(native.setGlobalColorMap).toHaveBeenLastCalledWith(texture);
        terrain.globalColorMap = null;
        expect(native.setGlobalColorMap).toHaveBeenLastCalledWith(null);
        terrain.globalColorStrength = 2;
        expect(terrain.globalColorStrength).toBe(1);
        terrain.globalColorStrength = -1;
        expect(terrain.globalColorStrength).toBe(0);
        texture.destroy();
    });
});

describe('Landscape tick and draw scheduling', () => {
    const fixtures: { terrain: Landscape; source: Node }[] = [];
    const systems: System[] = [];

    async function create (initialized = true) {
        const terrain = new Landscape();
        terrain.node = new Node();
        const source = new Node();
        Object.defineProperty(terrain, 'enabledInHierarchy', { get: () => true });
        Object.defineProperty(source, 'activeInHierarchy', { get: () => true });
        const native = createRuntime(initialized);
        (terrain as unknown as { _runtime: typeof native })._runtime = native;
        terrain.debugData.showBox = true;
        terrain.addQuerySource(source, 0);
        terrain.onEnable();
        await Promise.resolve();
        fixtures.push({ terrain, source });
        return { terrain, source, native };
    }

    afterEach(() => {
        director.resume();
        for (const system of systems.splice(0)) {
            director.unregisterSystem(system);
        }
        for (const { terrain, source } of fixtures.splice(0)) {
            terrain.onDestroy();
            terrain.node.destroy();
            source.destroy();
        }
    });

    test.each([false, true])('initialization failure does not register updates or enable physics (JSB=%s)', async (jsb) => {
        const platform = constants as { JSB: boolean };
        const previous = platform.JSB;
        platform.JSB = jsb;
        try {
            const { terrain, native } = await create(false);
            expect((terrain.physics as unknown as { _enabled: boolean })._enabled).toBe(false);
            director.tick(1 / 60);
            expect(native.update).not.toHaveBeenCalled();
            expect(native.drawDebugBounds).not.toHaveBeenCalled();
        } finally {
            platform.JSB = previous;
        }
    });

    test('a completed cancelled enable cannot register updates after disable', async () => {
        const { terrain, native } = await create();
        terrain.onDisable();
        let finish!: (initialized: boolean) => void;
        native.onEnable.mockImplementation(() => new Promise<boolean>((resolve) => {
            finish = resolve;
        }));
        terrain.onEnable();
        terrain.onDisable();
        finish(true);
        await Promise.resolve();
        director.tick(1 / 60);
        expect(native.update).not.toHaveBeenCalled();
        expect(native.drawDebugBounds).not.toHaveBeenCalled();
    });

    test('ticks after physics camera callbacks and before drawing, regardless of registration order', async () => {
        const { source, native } = await create();
        const order: string[] = [];
        const physics = new System();
        physics.postUpdate = () => {
            source.setWorldPosition(12, 0, 34);
            order.push('physics-camera');
        };
        // Register after Landscape to verify priority rather than insertion order.
        systems.push(physics);
        director.registerSystem('LANDSCAPE_TEST_PHYSICS', physics, SystemPriority.LOW);
        native.update.mockImplementation(() => {
            expect(source.worldPosition.x).toBe(12);
            expect(source.worldPosition.z).toBe(34);
            expect(native.addQuerySource).toHaveBeenCalledWith(source, 0);
            order.push('tick');
        });
        native.drawDebugBounds.mockImplementation(() => order.push('draw'));
        director.tick(1 / 60);
        expect(order).toEqual(['physics-camera', 'tick', 'draw']);
        expect(native.update).toHaveBeenCalledTimes(1);
        expect(native.addQuerySource).toHaveBeenCalledTimes(1);

        director.emit(DirectorEvent.BEFORE_DRAW);
        director.emit(DirectorEvent.BEFORE_DRAW);
        expect(native.drawDebugBounds).toHaveBeenCalledTimes(3);
        expect(native.update).toHaveBeenCalledTimes(1);
        expect(native.addQuerySource).toHaveBeenCalledTimes(1);
    });

    test('component scheduling does not invoke update before the Landscape system', async () => {
        const { terrain, native } = await create();
        const scheduler = new ComponentScheduler();
        scheduler._onEnabled(terrain);
        try {
            scheduler.startPhase();
            scheduler.updatePhase(1 / 60);
            scheduler.lateUpdatePhase(1 / 60);
            expect(native.update).not.toHaveBeenCalled();
            director.tick(1 / 60);
            expect(native.update).toHaveBeenCalledTimes(1);
        } finally {
            scheduler._onDisabled(terrain);
        }
    });

    test('disable, re-enable and destroy remove stale registrations without duplicating ticks', async () => {
        const first = await create();
        const second = await create();
        director.tick(1 / 60);
        expect(first.native.update).toHaveBeenCalledTimes(1);
        expect(second.native.update).toHaveBeenCalledTimes(1);
        first.terrain.onDisable();
        director.tick(1 / 60);
        expect(first.native.update).toHaveBeenCalledTimes(1);
        expect(first.native.drawDebugBounds).toHaveBeenCalledTimes(1);
        expect(second.native.update).toHaveBeenCalledTimes(2);
        first.terrain.onEnable();
        await Promise.resolve();
        director.tick(1 / 60);
        expect(first.native.update).toHaveBeenCalledTimes(2);
        expect(first.native.drawDebugBounds).toHaveBeenCalledTimes(2);
        first.terrain.onDestroy();
        director.tick(1 / 60);
        expect(first.native.update).toHaveBeenCalledTimes(2);
        expect(first.native.drawDebugBounds).toHaveBeenCalledTimes(2);
        expect(second.native.update).toHaveBeenCalledTimes(4);
    });

    test('paused draws advance streaming once; resuming runs one system tick', async () => {
        const { native } = await create();
        director.pause();
        director.tick(1 / 60);
        expect(native.update).toHaveBeenCalledTimes(1);
        expect(native.addQuerySource).toHaveBeenCalledTimes(1);
        expect(native.drawDebugBounds).toHaveBeenCalledTimes(1);
        director.resume();
        director.tick(1 / 60);
        expect(native.update).toHaveBeenCalledTimes(2);
        expect(native.drawDebugBounds).toHaveBeenCalledTimes(2);
    });

    test('tick does not require a render camera and skips native updates until initialized', async () => {
        const { terrain, native } = await create();
        native.isInitialized.mockReturnValue(false);
        terrain.debugData.wireframe = true;
        director.tick(1 / 60);
        expect(native.setDebugData).toHaveBeenLastCalledWith(terrain.debugData);
        expect(native.addQuerySource).toHaveBeenCalledTimes(1);
        expect(native.update).not.toHaveBeenCalled();
        native.isInitialized.mockReturnValue(true);
        director.tick(1 / 60);
        expect(native.update).toHaveBeenCalledTimes(1);
    });
});
