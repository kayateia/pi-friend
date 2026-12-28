/**
 * pi-friend
 *
 * @license
 * Copyright 2026 Kayateia
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineMemoryBrowserPanel } from "./panel.js";

const plugin = {
  apiVersion: 5,
  name: "Memory",
  activate(context) {
    const { html } = context;
    const svg = context.svg ?? html;
    defineMemoryBrowserPanel();
    return {
      contributions: {
        applicationPanels: [
          {
            id: "memory-browser",
            order: 45,
            title: "Memory",
            icon: svg`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z"></path><path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H19v3H6.5"></path><path d="M9 8h6M9 12h4"></path></svg>`,
            render: (panelContext) => html`<memory-browser-panel .context=${panelContext}></memory-browser-panel>`,
          },
        ],
      },
    };
  },
};

export default plugin;
