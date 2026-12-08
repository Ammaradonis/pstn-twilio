const path = require('node:path');

const base = require('./webpack.config.js');

// The SignalWire API (src/signalwire-main.ts) is built with the same externals rule as
// the Twilio API, into its own folder, so a SignalWire build can never overwrite or
// delete the Twilio bundle at dist/main.js (and vice versa nothing here changes it).
module.exports = (options, webpack) => {
  const config = base(options, webpack);
  return {
    ...config,
    output: { ...(config.output ?? {}), path: path.join(__dirname, 'dist', 'signalwire') },
  };
};
