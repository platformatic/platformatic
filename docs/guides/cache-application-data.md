# Share a product cache between Watt applications

Our storefront caches products for a minute to avoid repeated database reads.
When we put a coffee grinder on sale, the catalog will invalidate the cached product
so the next shopper sees the new price right away.

## Set up the shop

Start with Node.js 24.20 or later and a Watt v4 project using ES modules, with `wattpm`,
`@platformatic/service` and `@platformatic/globals` at the same version. Create a directory
for each application in the project root:

```sh
mkdir -p web/catalog web/storefront
```

In the root `watt.config.js`, give each application a local port so we can try both
APIs from the terminal:

```js
import { createServiceConfig } from '@platformatic/service'
import { createWattConfig } from 'wattpm'

export default createWattConfig({
  applications: [
    {
      id: 'catalog',
      path: './web/catalog',
      config: createServiceConfig({
        plugins: { paths: ['./index.js'] },
        server: { hostname: '127.0.0.1', port: 3043 }
      })
    },
    {
      id: 'storefront',
      path: './web/storefront',
      config: createServiceConfig({
        plugins: { paths: ['./index.js'] },
        server: { hostname: '127.0.0.1', port: 3042 }
      })
    }
  ],
  cache: { ttl: 60000, maxEntries: 1000 }
})
```

`@platformatic/service` creates a Fastify server for each application and loads its
`index.js` as a plugin. The `cache` setting gives both plugins access to the same
in-memory cache, with room for 1,000 entries and a one-minute lifetime.

## Change the price where the data lives

Start with `web/catalog/index.js`. The catalog owns the database. It stores prices in
cents. We'll use the `products` namespace in the default cache so a product and a coupon
can have the same code without overwriting each other.

```js
import { getCache } from '@platformatic/globals'
import { DatabaseSync } from 'node:sqlite'

export default async function catalog (app) {
  const cache = await getCache()
  const products = cache.namespace('products')
  const db = new DatabaseSync(new URL('./shop.db', import.meta.url))
  app.addHook('onClose', async () => db.close())

  db.exec(`
    CREATE TABLE IF NOT EXISTS products (sku TEXT PRIMARY KEY, name TEXT, price INTEGER);
    INSERT OR IGNORE INTO products VALUES ('grinder', 'Coffee grinder', 4900);
  `)
  const find = db.prepare('SELECT * FROM products WHERE sku = ?')
  const update = db.prepare('UPDATE products SET price = ? WHERE sku = ? RETURNING *')

  app.get('/products/:sku', async (request, reply) => {
    const product = find.get(request.params.sku)
    if (!product) {
      return reply.code(404).send({ error: 'Product not found' })
    }

    return product
  })

  app.patch('/products/:sku', async (request, reply) => {
    const { sku } = request.params
    const price = request.body?.price
    if (!Number.isSafeInteger(price) || price < 0) {
      return reply.code(400).send({ error: 'Expected a price in cents' })
    }

    const product = update.get(price, sku)
    if (!product) {
      return reply.code(404).send({ error: 'Product not found' })
    }

    await products.delete(sku)
    return product
  })
}
```

The order matters. If we deleted the entry first, the storefront could read the old
price from SQLite and put it straight back in the cache. With a database transaction,
wait until the commit succeeds before calling `delete`.

The two operations are still separate. A read already in flight can repopulate the
cache with an older price, and a failed invalidation won't roll back the sale. At
checkout, confirm the price with the catalog before charging the customer.

## Read the product from the storefront

In `web/storefront/index.js`, look up the SKU before calling the catalog. We'll add
an `X-Product-Source` header so you can follow each request without reading the logs.

```js
import { getCache } from '@platformatic/globals'

export default async function storefront (app) {
  const cache = await getCache()
  const products = cache.namespace('products')

  app.get('/products/:sku', async (request, reply) => {
    const { sku } = request.params
    const entry = await products.get(sku)
    if (entry !== undefined) {
      reply.header('X-Product-Source', 'cache')
      return entry.value
    }

    const response = await fetch(`http://catalog.plt.local/products/${encodeURIComponent(sku)}`)
    const product = await response.json()
    if (!response.ok) {
      return reply.code(response.status).send(product)
    }

    await products.set(sku, product)
    reply.header('X-Product-Source', 'catalog')
    return product
  })
}
```

`getCache()` gives each worker a client for the default cache. A hit returns
an entry, so the handler sends `entry.value`. On a miss, the request goes through
Watt's internal network to `catalog.plt.local`. Only successful lookups go into the
cache. If a shopper guesses the URL of a product we haven't published yet, their
404 won't hide the product when we add it.

## Put the grinder on sale

Start Watt from the project root:

```sh
npx wattpm start
```

In another terminal, ask for the grinder twice within a minute:

```sh
curl -i http://127.0.0.1:3042/products/grinder
curl -i http://127.0.0.1:3042/products/grinder
```

On a fresh database both responses contain the same product:

```json
{"sku":"grinder","name":"Coffee grinder","price":4900}
```

Look at `x-product-source`. The first request says `catalog`, the second says `cache`.
Now drop the price from $49 to $39. Notice the port change: we're writing directly to
the catalog on **3043**.

```sh
curl -X PATCH http://127.0.0.1:3043/products/grinder \
  -H 'content-type: application/json' \
  -d '{"price":3900}'
```

Go back to the storefront **before the minute is up**:

```sh
curl -i http://127.0.0.1:3042/products/grinder
curl -i http://127.0.0.1:3042/products/grinder
```

The first response says `catalog` and shows `3900`. The next says `cache` and still
shows `3900`. The catalog never had to find out which storefront worker served the
first request. Both applications used the same namespace and SKU.

Try restarting Watt and reading the grinder again. The first request goes back to
the catalog, but the sale price survives because SQLite stores it in `web/catalog/shop.db`.
If just the cache worker restarts, Watt recreates the cache from configuration and existing
clients reconnect. During that window, reads can fail with `MEMORIA_DISCONNECTED`.
If the catalog can handle the extra traffic, you can fall back to it while the
cache is unavailable. See [cache worker recovery](../reference/runtime/globals.md#cache-worker-recovery).

## Invalidate pages when a product changes

The storefront may also cache a page built from the product. Deleting only the product
would leave that page showing the old price. Declare the product as a parent so Memoria
can invalidate both entries together.

Add this code inside the `storefront` plugin in `web/storefront/index.js`, after the
existing product route. The endpoint returns the page's data as JSON:

```js
const pages = cache.namespace('pages')

app.get('/pages/:sku', async (request, reply) => {
  const { sku } = request.params
  const entry = await pages.get(sku)
  if (entry !== undefined) {
    reply.header('X-Page-Source', 'cache')
    return entry.value
  }

  const productEntry = await products.get(sku)
  let product = productEntry?.value
  if (product === undefined) {
    const response = await fetch(`http://catalog.plt.local/products/${encodeURIComponent(sku)}`)
    product = await response.json()
    if (!response.ok) {
      return reply.code(response.status).send(product)
    }

    await products.set(sku, product)
  }

  const page = {
    title: `Buy ${product.name}`,
    price: `$${(product.price / 100).toFixed(2)}`
  }
  await pages.set(sku, page, { parentIds: [products.ref(sku)] })
  reply.header('X-Page-Source', 'rendered')
  return page
})
```

`products.ref(sku)` returns the product's absolute cache ID, such as `products/grinder`.
Passing just `sku` would refer to a different entry at the root of the cache.
The `products` and `pages` namespaces share the same default cache, so dependencies
can cross their namespace boundaries. Separate caches do not share dependency graphs.

Restart Watt to load the new route, then request the page twice within a minute:

```sh
curl -i http://127.0.0.1:3042/pages/grinder
curl -i http://127.0.0.1:3042/pages/grinder
```

After the sale above, both responses contain
`{"title":"Buy Coffee grinder","price":"$39.00"}`. The first says
`x-page-source: rendered`; the second says `x-page-source: cache`.

Change the price again and read the page before its TTL expires:

```sh
curl -X PATCH http://127.0.0.1:3043/products/grinder \
  -H 'content-type: application/json' \
  -d '{"price":2900}'
curl -i http://127.0.0.1:3042/pages/grinder
curl -i http://127.0.0.1:3042/pages/grinder
```

The catalog still calls only `products.delete(sku)`. Memoria removes the product and
its dependent page. The next page request fetches the new product, rebuilds the page
with `$29.00`, and says `rendered`. The following request says `cache`.
The catalog does not need to know which pages depend on the product.

Replacing a parent with `set()` also invalidates its descendants. To keep the updated
product cached, replace `await products.delete(sku)` in the catalog's PATCH handler with:

```js
await products.set(sku, product)
```

Keep that write after the database update commits. Repeat the price change with another
price: the page is rebuilt, but the product is already in the cache. Neither approach
makes a database write and cache invalidation atomic; the concurrent-read caveat above
still applies.

Dependencies can have several parents and cascade through multiple levels. A page
depending on a product can itself be the parent of another cached result.
TTL is different: expiration does not recursively delete descendants, although an
entry cannot outlive an existing parent's expiration. Tags group entries for lookup
or explicit deletion; assigning the same tag does not create an invalidation dependency.

## What if the shop runs on two servers?

Each Watt process has its own memory. If the catalog on one server changes the price,
the storefront on the other server can keep showing $49 until its entry expires.

To share entries across processes, install the adapter in the Watt project root:

```sh
npm install @platformatic/memoria-valkey
```

Use Valkey 9 or later or Redis 8 or later. Set `VALKEY_URL` in both deployments to
the same database, for example `valkey://localhost:6379/0` for a local test. Replace
the `cache` setting in `watt.config.js` with:

```js
cache: {
  adapter: 'valkey',
  url: process.env.VALKEY_URL,
  prefix: 'shop',
  ttl: 60000,
  maxEntries: 1000
}
```

For Redis, use `adapter: 'redis'` with a Redis URL. For a cluster, replace the `url`
line with `nodes: ['cache-a:6379', 'cache-b:6379', 'cache-c:6379'],` using your seed
addresses. Keep the same prefix across replicas and use a different one for staging.

The Fastify handlers stay the same. In a real deployment, the catalog replicas also
need a shared database. Two separate SQLite files would give you two different prices
as soon as the cache expired. Once both replicas read the same data, repeat the sale
above, sending the update to one server and the storefront requests to the other.

## When to create a cache in code

Suppose a supplier sends a spreadsheet of new products every night. One application
worker needs a short-lived lookup cache for the current import, separate from the
shared product cache. Use `getCacheModule()` to create it with Watt's own Memoria module:

```js
import { getCacheModule } from '@platformatic/globals'

export async function processImport (rows, processRows) {
  const { createMemoryCache } = getCacheModule()
  await using suppliers = createMemoryCache({ ttl: 300000 })

  for (const row of rows) {
    await suppliers.set(row.code, row)
  }

  await processRows(suppliers)
}
```

`getCacheModule()` returns the core module resolved by Watt, so the application does
not need to install a separate copy of `@platformatic/memoria`. It is available even
when Watt's shared cache is disabled.

This import cache is local to the application worker, even if Watt's shared cache uses
Valkey. It is not automatically shared with other workers or restored by Watt.
`processRows` can query the supplier lookup while processing the import.
`await using` closes it when the function finishes, including on failure. The five-minute
TTL expires individual entries; it does not close the cache.
For a cache that lives as long as the application, register it with
`registerCloseCallback(cache)` instead. To share a manually created cache across threads,
use the native module's `createWorkerServer()` and `createWorkerCache()` APIs explicitly.
See the [cache API](../reference/runtime/globals.md#application-caches) and
[configuration reference](../reference/runtime/configuration.md#cache) for the full options.
