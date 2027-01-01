// Converted from v3 JSON by scripts/convert-fixtures.mjs
export default {
  watch: false,
  applications: [
    {
      id: 'observer',
      path: './services/observer'
    },
    {
      id: 'target',
      path: './services/target',
      workers: 2
    }
  ],
  logger: {
    level: 'info'
  },
  health: {
    enabled: false
  }
}
