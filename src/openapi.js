'use strict';

// OpenAPI 3 spec served at /openapi.json; Swagger UI at /docs.
const errorResponse = {
  description: 'Error in the shared format',
  content: {
    'application/json': {
      schema: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'INVALID_TRANSITION' },
              message: { type: 'string' },
            },
          },
        },
      },
    },
  },
};

const orderSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', example: 'ord_1' },
    status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
    total: { type: 'number', example: 499 },
    customer_id: { type: 'string' },
    restaurant_id: { type: 'string' },
    rider_id: { type: 'string', nullable: true },
    payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED'] },
    items: { type: 'array', items: { type: 'object' } },
    pickup: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
    dropoff: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
    rider_location: { type: 'object', nullable: true },
    eta_seconds: { type: 'integer', nullable: true },
    eta_minutes: { type: 'integer', nullable: true },
  },
};

const openapiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Delivery Backend',
    version: '1.0.0',
    description:
      'Orders, async dispatch, rider locations, live SSE tracking, signed payment webhooks and grounded AI support. All errors use {error:{code,message}}.',
  },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: { Order: orderSchema },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/api/auth/register': {
      post: {
        summary: 'Register a customer, restaurant or rider',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'email', 'password'],
                properties: {
                  name: { type: 'string' },
                  email: { type: 'string' },
                  password: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Actor and JWT' }, 400: errorResponse, 409: errorResponse },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Login with email and password',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: { email: { type: 'string' }, password: { type: 'string' } },
              },
            },
          },
        },
        responses: { 200: { description: 'Actor and JWT' }, 401: errorResponse },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order (customer). Send Idempotency-Key to make retries safe.',
        parameters: [
          { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        qty: { type: 'number' },
                        price: { type: 'number' },
                      },
                    },
                  },
                  total: { type: 'number' },
                  dropoff: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Created (or replayed) order', content: { 'application/json': { schema: orderSchema } } },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
        },
      },
      get: {
        summary: 'List orders visible to the caller',
        responses: { 200: { description: 'Orders' }, 401: errorResponse },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get one order',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: { description: 'Order', content: { 'application/json': { schema: orderSchema } } },
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Move an order through the state machine (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED, or CANCELLED)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Updated order', content: { 'application/json': { schema: orderSchema } } },
          403: errorResponse,
          404: errorResponse,
          409: errorResponse,
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Live tracking stream (SSE): snapshot, then status/location/assigned events with ETA. Token via Authorization header or ?token=.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'text/event-stream' }, 403: errorResponse, 404: errorResponse },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Rider location ping (every ~5s). Also the online heartbeat; silent 60s means offline.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: { lat: { type: 'number' }, lng: { type: 'number' } },
              },
            },
          },
        },
        responses: { 200: { description: 'Ping recorded' }, 400: errorResponse, 403: errorResponse },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'Pending dispatch offers for a rider',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: '{offers: [{offer_id, order_id}]}',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: { offer_id: { type: 'string' }, order_id: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          },
          403: errorResponse,
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Accept a dispatch offer (atomic; 409 if expired, taken, or rider at capacity)',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'Assigned' }, 403: errorResponse, 404: errorResponse, 409: errorResponse },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        summary: 'Reject a dispatch offer; the order moves to the next rider immediately',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: { 200: { description: 'Rejected' }, 403: errorResponse, 409: errorResponse },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Signed payment webhook. X-Signature: t=<unix>,v1=<HMAC-SHA256(secret, "<t>.<raw body>")>. Idempotent by event id.',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    properties: { order_id: { type: 'string' }, amount: { type: 'number' } },
                  },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'Received (duplicate:true on replay)' }, 400: errorResponse },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'AI support: grounded answers from real order data via tool calls, with delay-reason classification',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: { order_id: { type: 'string' }, question: { type: 'string' } },
              },
            },
          },
        },
        responses: { 200: { description: 'Answer with status, ETA and delay_reason' }, 403: errorResponse, 404: errorResponse },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Eval test hook (EVAL_MODE=true): create riders/restaurants/customers near a point',
        security: [],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer' },
                  restaurants: { type: 'integer' },
                  customers: { type: 'integer' },
                  near: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
                  rider_capacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Actors with tokens' }, 404: errorResponse },
      },
    },
    '/api/admin/stats': {
      get: {
        summary: 'Ops stats: orders by status, riders online, pending offers, surge factor (admin)',
        responses: { 200: { description: 'Stats' }, 403: errorResponse },
      },
    },
  },
};

module.exports = { openapiSpec };
