'use strict';

const express = require('express');
const {
  parseListOrdersQuery,
  parseOrderIdParam,
} = require('../orders');

/**
 * Provisional REST router for order viewing, searching, and mutations.
 * Keeps HTTP validation separate from business logic and database infrastructure.
 */
function createOrdersRouter({ orderService }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    const query = parseListOrdersQuery(req.query);
    const result = await orderService.listOrders(query);
    res.status(200).json(result);
  });

  router.get('/:id', async (req, res) => {
    const id = parseOrderIdParam(req.params.id);
    const result = await orderService.getOrderById({ id });
    res.status(200).json(result);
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
