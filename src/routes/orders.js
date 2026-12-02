'use strict';

const express = require('express');
const {
  parseListOrdersQuery,
  parseOrderIdParam,
} = require('../orders');

/**
 * Read responses stay bare rows (the console's contract). Which copy answered is
 * reported in headers so tests and the demo can show it without the caller ever
 * choosing a node.
 */
function setReadHeaders(res, result) {
  res.set('Cache-Control', 'no-store');
  res.set('X-Read-Source', result.source);
  if (result.missing && result.missing.length > 0) {
    res.set('X-Read-Missing', result.missing.join(','));
  }
}

/**
 * REST router for order viewing, searching, and mutations.
 * Keeps HTTP validation separate from business logic and database infrastructure.
 */
function createOrdersRouter({ orderService }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    const query = parseListOrdersQuery(req.query);
    const result = await orderService.listOrders(query);
    setReadHeaders(res, result);
    res.status(200).json(result.orders);
  });

  router.get('/:id', async (req, res) => {
    const id = parseOrderIdParam(req.params.id);
    const result = await orderService.getOrderById({ id });
    setReadHeaders(res, result);
    res.status(200).json(result.order);
  });

  router.post('/', async (req, res) => {
    const result = await orderService.createOrder(req.body);
    res.status(201).json(result);
  });

  router.patch('/:id', async (req, res) => {
    const id = parseOrderIdParam(req.params.id);
    const result = await orderService.updateOrder({ id, patch: req.body });
    res.status(200).json(result);
  });

  router.delete('/:id', async (req, res) => {
    const id = parseOrderIdParam(req.params.id);
    const result = await orderService.deleteOrder({ id });
    res.status(200).json(result);
  });

  return router;
}

module.exports = {
  createOrdersRouter,
};
