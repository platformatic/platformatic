# Ignoring Entities and Fields

`@platformatic/sql-openapi` allows to selectively ignore entities and fields in your API

## Ignoring Entities 

To ignore entities, use the following configuration

```js
app.register(require('@platformatic/sql-openapi'), {
  ignore: {
    category: true
  }
})
```

In this example, the `category` entity will be ignored and not included in the API.

## Ignoring Individual Fields

To ignore specific fields within an entity, use the configuration below:

```js
app.register(require('@platformatic/sql-openapi'), {
  ignore: {
    category: {
      name: true
    }
  }
})
```
In this example, the `name` field within the `category` entity will be ignored and not included in the API.

The field is named in camelCase, as in the API. An ignored field is left out of the responses and of the `fields` parameter, and cannot be used in `where`, `where.or` or `orderby`. It is still part of the entity in the other APIs, such as GraphQL and the entity API used by plugins: use [`@platformatic/db-authorization`](../db/authorization/overview.md) rules to restrict access to it.

## Ignoring entity routes

You can also ignore specific auto-generated routes for an entity.

```js
app.register(require('@platformatic/sql-openapi'), {
  ignoreRoutes: {
    { method: 'GET', path: '/categories' },
    { method: 'GET', path: '/categories/{id}' },
    { method: 'DELETE', path: '/categories/{id}' },
    { method: 'DELETE', path: '/posts/{id}' }
  }
})
```

Here the routes for `categories` and `posts` will be ignored and not available in the API.

## Ignoring All Reverse Relationship Routes

If you want to disable all relationship-navigation routes at once (both reverse relationships like `GET /owners/{id}/posts` and FK-navigation routes like `GET /posts/{id}/owner`), use `ignoreAllReverseRoutes`:

```js
app.register(require('@platformatic/sql-openapi'), {
  ignoreAllReverseRoutes: true
})
```

This is equivalent to manually adding every relationship route to `ignoreRoutes`. Regular CRUD routes (GET, POST, PUT, DELETE on base entities) are not affected.
