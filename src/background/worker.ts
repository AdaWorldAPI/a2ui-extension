/**
 * A2UI Background Service Worker
 * 
 * Maintains the gRPC-Web stream, routes frames between
 * popup/sidepanel/content scripts, and handles caster mode.
 * 
 * The service worker IS the stream — popup and sidepanel
 * just send/receive frames via chrome.runtime messaging.
 */

import { A2UITransport, A2UIConfig } from '../protocol/transport';
import { A2UIFrame, BTN, BHV, routeButtons } from '../protocol/frame';

let transport: A2UITransport | null = null;
let casterActive = false;

// ─── Message Protocol ────────────────────────────────────────
// All extension components communicate via these message types

interface A2UIMessage {
  type: 'connect' | 'disconnect' | 'send_frame' | 'cypher' | 'status' | 'frame_event' | 'caster_event';
  payload?: unknown;
}

// ─── Connection Management ───────────────────────────────────

async function connect(endpoint: string): Promise<void> {
  if (transport?.isConnected()) {
    transport.disconnect();
  }
  
  const config: A2UIConfig = {
    endpoint,
    
    onFrame: (frame: A2UIFrame) => {
      // Broadcast to all extension contexts
      chrome.runtime.sendMessage({
        type: 'frame_event',
        payload: {
          raw: frame.raw().toString(),
          buttons: frame.buttons(),
          behaviors: frame.behaviors(),
          fingerprint: frame.fingerprintHex(),
        },
      }).catch(() => {}); // ignore if no listeners
      
      // Handle caster frames
      if (frame.has(BHV.CASTER_FRAME)) {
        chrome.runtime.sendMessage({
          type: 'caster_event',
          payload: { mode: 'frame' },
        }).catch(() => {});
      }
    },
    
    onCypher: (envelope) => {
      chrome.runtime.sendMessage({
        type: 'frame_event',
        payload: { cypher: envelope },
      }).catch(() => {});
    },
    
    onConnect: () => {
      chrome.action.setBadgeText({ text: '●' });
      chrome.action.setBadgeBackgroundColor({ color: '#00ff88' });
      broadcastStatus('connected');
    },
    
    onDisconnect: () => {
      chrome.action.setBadgeText({ text: '' });
      broadcastStatus('disconnected');
    },
    
    onError: (err) => {
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setBadgeBackgroundColor({ color: '#ff4444' });
      console.error('[A2UI]', err.message);
    },
  };
  
  transport = new A2UITransport(config);
  await transport.connect();
  
  // Persist endpoint
  await chrome.storage.local.set({ endpoint });
}

function broadcastStatus(status: string): void {
  chrome.runtime.sendMessage({
    type: 'status',
    payload: { status, caster: casterActive },
  }).catch(() => {});
}

// ─── Message Handler ─────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg: A2UIMessage, _sender, sendResponse) => {
  switch (msg.type) {
    case 'connect': {
      const { endpoint } = msg.payload as { endpoint: string };
      connect(endpoint).then(() => sendResponse({ ok: true }))
        .catch(err => sendResponse({ ok: false, error: err.message }));
      return true; // async response
    }
    
    case 'disconnect': {
      transport?.disconnect();
      transport = null;
      sendResponse({ ok: true });
      break;
    }
    
    case 'send_frame': {
      const { raw } = msg.payload as { raw: string };
      const frame = A2UIFrame.from(BigInt(raw));
      
      // Local routing first (immediate feedback)
      const localResponse = routeButtons(frame);
      chrome.runtime.sendMessage({
        type: 'frame_event',
        payload: {
          raw: localResponse.raw().toString(),
          behaviors: localResponse.behaviors(),
          source: 'local',
        },
      }).catch(() => {});
      
      // Then send upstream
      transport?.send(frame);
      
      // Handle caster toggle
      if (frame.has(BTN.CAST_START)) casterActive = true;
      if (frame.has(BTN.CAST_STOP)) casterActive = false;
      
      sendResponse({ ok: true });
      break;
    }
    
    case 'cypher': {
      const { query, params, hint } = msg.payload as {
        query: string;
        params?: Record<string, string>;
        hint?: string;
      };
      transport?.cypher(query, params, hint);
      sendResponse({ ok: true });
      break;
    }
    
    case 'status': {
      sendResponse({
        connected: transport?.isConnected() ?? false,
        caster: casterActive,
      });
      break;
    }
  }
});

// ─── Side Panel Registration ─────────────────────────────────

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false });

// ─── Auto-reconnect on startup ───────────────────────────────

chrome.storage.local.get(['endpoint'], (result) => {
  if (result.endpoint) {
    connect(result.endpoint).catch(console.error);
  }
});
