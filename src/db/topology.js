'use strict';

const { VALID_NODE_IDS } = require('../config/constants');

const ORDER_ID_MIN = 1;
const ORDER_ID_MAX = 2147483647; // MySQL signed INT max

class TopologyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TopologyError';
    this.code = 'INVALID_TOPOLOGY_INPUT';
  }
}

function isValidNodeKey(nodeKey) {
  return typeof nodeKey === 'string' && VALID_NODE_IDS.includes(nodeKey);
}

function assertNodeKey(nodeKey) {
  if (!isValidNodeKey(nodeKey)) {
    throw new TopologyError(
      `Invalid node key: expected one of [${VALID_NODE_IDS.join(', ')}]`
    );
  }
  return nodeKey;
}

/**
 * Validates that an order ID is a safe positive integer within MySQL signed INT bounds.
 */
function validateOrderId(orderId) {
  if (
    typeof orderId !== 'number' ||
    !Number.isSafeInteger(orderId) ||
    orderId < ORDER_ID_MIN ||
    orderId > ORDER_ID_MAX
  ) {
    throw new TopologyError(
      `Invalid orderId: expected integer between ${ORDER_ID_MIN} and ${ORDER_ID_MAX}`
    );
  }
  return orderId;
}

/**
 * Determines the horizontal fragment node for an order ID using id modulo 2.
 */
function getFragmentNode(orderId) {
  const id = validateOrderId(orderId);
  return id % 2 === 1 ? 'odd' : 'even';
}

/**
 * Returns the canonical central and fragment placement for an order ID
 * without enforcing write authority or automatic replica fallback.
 */
function getRecordPlacement(orderId) {
  const id = validateOrderId(orderId);
  const fragmentNode = getFragmentNode(id);
  return Object.freeze({
    orderId: id,
    parity: fragmentNode,
    centralNode: 'central',
    fragmentNode,
    nodes: Object.freeze(['central', fragmentNode]),
  });
}

module.exports = {
  ORDER_ID_MIN,
  ORDER_ID_MAX,
  TopologyError,
  isValidNodeKey,
  assertNodeKey,
  validateOrderId,
  getFragmentNode,
  getRecordPlacement,
};
