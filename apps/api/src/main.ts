import 'reflect-metadata';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
const app = await createApp(config);
await app.listen(config.port, config.bindHost);
