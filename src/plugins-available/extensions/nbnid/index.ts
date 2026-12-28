import { readFileSync } from 'node:fs';
import type { Application } from 'express';
import type { ExtensionPlugin } from '../../../plugins/extension/interface.ts';
import type { PluginConfig } from '../../../plugins/types.ts';
import { readServerKey } from './keys.ts';
import { PairingServer } from './pairing.ts';
import { pairPath, registerRoutes } from './routes.ts';
import { readSettings, type Settings } from './settings.ts';
import { checkTable } from './store.ts';

let settings: Settings;
let pairings: PairingServer;

const plugin: ExtensionPlugin = {
    meta: {
        name: 'nbnid',
        version: '1.0.0',
        type: 'extension',
        description: 'Pairs ZX Spectrum Nexts with accounts, and checks their keys for other services',
    },

    async initialize(config: PluginConfig) {
        settings = readSettings();
        const serverKey = readServerKey(readFileSync(settings.serverKeyFile));
        await checkTable();
        pairings = new PairingServer(settings, serverKey, (authcode) => new URL(pairPath(authcode), config.provider_url).href);
        await pairings.listen();
    },

    async shutdown() {
        await pairings.close();
    },

    getRoutes(app: Application) {
        registerRoutes(app, settings, pairings);
    },
};

export default plugin;
