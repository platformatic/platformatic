export default {
  module: '@platformatic/gateway',
  server: { hostname: '127.0.0.1', port: 0 },
  gateway: {
    applications: [
      { id: 'service', proxy: { prefix: '/service' } },
      { id: 'db', proxy: { prefix: '/db' } }
    ]
  }
}
