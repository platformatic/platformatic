// Converted from v3 JSON by scripts/convert-fixtures.mjs
export default {
  watch: false,
  loadBalancing: 'least-inflight',
  applications: [
    {
      id: 'caller',
      path: '../services/caller'
    },
    {
      id: 'target',
      path: '../services/target',
      workers: 2
    }
  ],
  logger: {
    level: 'error'
  },
  health: {
    enabled: false
  }
}
