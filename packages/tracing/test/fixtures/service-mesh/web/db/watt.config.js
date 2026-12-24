export default {
  module: '@platformatic/db',
  db: { connectionString: 'sqlite://:memory:' },
  plugins: { paths: ['../service/plugin.js'] }
}
