// The default engine factory. Only `watch` and `doctor` import it, so no other command loads the
// WhatsApp Web engine (spec 3a).
import { createWhatsAppWebEngine } from '../engine/whatsapp-web/engine.js';

export const defaultEngineFactory = (config, log) =>
  createWhatsAppWebEngine({ port: config.port, chromeCmd: config.chromeCmd, log });
