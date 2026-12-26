'use strict';

const config = require('./config');
const { createApp } = require('./app');
const dispatch = require('./dispatch');

const app = createApp();
dispatch.startSweeper();

app.listen(config.port, () => {
  console.log(`tomato-delivery-backend listening on :${config.port} (evalMode=${config.evalMode})`);
});
