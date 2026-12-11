'use strict';
const { OpencodeBridge } = require('./bridge');

let instance = null;

function initBridge({ dataDir, log }) {
  if (instance) return instance;
  instance = new OpencodeBridge({ dataDir, log });
  return instance;
}

function bridge() {
  return instance;
}

module.exports = { initBridge, bridge };
