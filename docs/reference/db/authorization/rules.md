# Rules

## Introduction

Authorization rules in Platformatic DB define what operations users can perform on the REST or GraphQL APIs. 

## Defining Rules

### Basic Rule Structure

Every authorization rule must include the following:

- `role` (required) — Specifies the user role name as a string, which must align with roles set by an external authentication service.
- `entity` or `entities` (optional) — Defines one or more Platformatic DB entities the rule applies to. At least one of `entity` or `entities` must be specified. Use `'*'` to apply the rule to all entities; rules are evaluated in order, so more specific rules for the same role must be defined before the wildcard one.
- `defaults` (optional) — Sets default values for entity fields from [user metadata](#set-entity-fields-from-user-metadata).

### How Roles Are Matched

The roles of the requesting user are read from the user metadata under the key configured by `authorization.roleKey` (default `X-PLATFORMATIC-ROLE`, a comma-separated list) or from a nested property path configured with `authorization.rolePath` (e.g. `user.roles`). Unauthenticated requests get the single role configured by `authorization.anonymousRole` (default `anonymous`).

For every operation on an entity, the rules of that entity are evaluated **in the order they are defined** and, by default, the first rule whose `role` matches one of the user's roles wins (`first-match`). For example, with:

```json
{
  "authorization": {
    "rules": [
      { "role": "admin", "entity": "page", "find": true, "save": true, "delete": true },
      { "role": "user", "entity": "page", "find": true, "save": true, "delete": false },
      { "role": "anonymous", "entity": "page", "find": true, "save": false, "delete": false }
    ]
  }
}
```

- a user with roles `admin,user` matches the first rule and can delete pages;
- a user with role `user` matches the second rule and cannot delete;
- an unauthenticated request matches the `anonymous` rule and can only read.

If no rule matches the user's roles, the operation is rejected.

With `authorization.roleMergeStrategy` set to `most-permissive` (default `first-match`), all the rules matching any of the user's roles are merged instead, and truthy permissions win over falsy ones.

### Supported Operations

Each rule can specify permissions for CRUD operations (`find`, `save`, `insert`, `delete`, `updateMany`). The `find` permission also governs counting: the `count` entity method, the `count<Entities>` GraphQL query and the `X-Total-Count` REST header apply the same checks as `find`. The `save` permission governs both the updates and the creation of new rows, unless an `insert` permission is specified: in that case `insert` governs the creation of new rows (the `insert` and `insertMany` entity methods, and `save` and `upsert` without the primary keys) and `save` only the updates. Here's an example illustrating how these permissions are structured:

```json title="Example JSON object"
{
  "role": "user",
  "entity": "page",
  "find": true,
  "save": false,
  "delete": {
    "checks": {
      "userId": "X-PLATFORMATIC-USER-ID"
    }
  }
}
```

This configuration allows users with the `user` role to `find` and `delete` pages where the `userId` matches their user `ID`, but they cannot save changes to pages.

## Advanced Authorization Controls

### Operation Checks

For more fine-grained control, use the `checks` field to define conditions under which operations can be executed. Every entity operation — such as `find`, `insert`, `save` or `delete` — can have authorization `checks` specified for them. This value can be `false` (operation disabled) or `true` (operation enabled with no checks).

```json title="Example JSON object"
{
  "role": "user",
  "entity": "page",
  "find": {
    "checks": {
      "userId": "X-PLATFORMATIC-USER-ID"
    }
  }
}
```

Here a user with a `user` role executes a `findPage` operation and can access all the data for `userId` metadata with the value key `X-PLATFORMATIC-USER-ID`. It's possible to specify more complex rules using all the supported [where clause operators](../../sql-mapper/entities/api.md#where-clause). When a check has several operators, all of them apply: `{ "id": { "gt": "X-MIN-ID", "lt": "X-MAX-ID" } }` matches the rows with `id` between the two values.

:::important
Note that `userId` MUST exist as a field in the database table to use this feature.
:::

If the user does not have the property used by a check (for example the `X-PLATFORMATIC-USER-ID` claim is missing from the JWT, or it is `null`), the operation is rejected: a check never matches the rows where the field is `NULL`.

### GraphQL events and subscriptions

Platformatic DB supports GraphQL subscriptions, which require specific authorization checks based on `find` permissions. The only permissions that are supported are:

1. `find: false`, the subscription for that role is disabled
2. `find: { checks: { [prop]: 'X-PLATFORMATIC-PROP' } }` validates that the given prop is equal
3. `find: { checks: { [prop]: { eq: 'X-PLATFORMATIC-PROP' } } }` validates that the given prop is equal

A role without a rule for the entity cannot subscribe. With a `checks` rule, the user must carry the checked
value (`X-PLATFORMATIC-PROP` above), and that value cannot contain `/`, `+` or `#`. Otherwise the subscription is
rejected. A role whose `find` rule has no `checks`, such as `platformatic-admin`, receives the events of every user.

Deleted events carry only the primary key, so a role can subscribe to them only if its `find` rule allows reading the
primary key field. A `find` rule written as a function cannot authorize deleted events.

:::note 
Conflicting rules across roles for different equality checks will not be supported.
:::

### Checks on write operations

For `save`, `insert` and `updateMany`, the checks restrict both the rows that can be changed and the values that can be written, so that a user cannot create a row for another user, or move one of their rows to another user:

- when a row is created, every checked field must be set (directly or through [`defaults`](#set-entity-fields-from-user-metadata)) and its value must satisfy the check;
- when rows are updated, the checked fields present in the input must satisfy the check, the others are left unchanged.

For example, with `"save": { "checks": { "userId": "X-PLATFORMATIC-USER-ID" } }`, a user with `X-PLATFORMATIC-USER-ID` equal to `42` can create pages only with `userId` set to `42`, and cannot change the `userId` of their pages. The `eq`, `neq`, `in`, `nin`, `gt`, `gte`, `lt` and `lte` operators are verified on the input; with any other operator, writing the checked field is rejected. These checks are not applied to [programmatic rules](#programmatic-rules), whose functions only return the `where` clause.

A `save` or `upsert` with all the primary keys is an update of an existing row: if the row is deleted after it has been checked, it is created again only when the `insert` permission and its checks allow it. The input of a write operation must be an object.

## Restrict Access to Entity Fields

Platformatic DB allows the specification of `fields` arrays in authorization rules to limit the columns a user can interact with during database operations. 

For `save` operations, it's important to include all not-nullable fields in the configuration to prevent runtime errors due to missing data. Platformatic performs these checks at startup to ensure configurations are correct.

```json title="Example JSON object"
{
  "rule": {
    "entity": "page",
    "role": "user",
    "find": {
      "checks": {
        "userId": "X-PLATFORMATIC-USER-ID"
      },
      "fields": ["id", "title"]
    }
  }
}
```

In this configuration, a user with the `user` role can only access the `id` and `title` fields of the `page` entity.

The `fields` list of a `find` rule also applies to the `where` and `orderBy` clauses of `find` and `count` operations: filtering or sorting on a field that is not in the list is rejected with a `PLT_DB_AUTH_FIELD_UNAUTHORIZED` error. Otherwise the value of a hidden field could be recovered through filters such as `where.secret.like=a%`. The rule's own `checks` are not affected by this limit, so in the example above the `userId` check keeps working even though `userId` cannot be selected, filtered or sorted on by the user.

The `fields` list of an `updateMany` rule applies to the input, the `where` clause and the returned fields, so a user cannot write, filter on or read back a field that is not in the list. The `fields` list of a `delete` rule applies to the `where` clause and the returned fields. In both cases, when no fields are selected all the fields of the entity are returned, so the request is rejected unless the list contains every field: clients must select the fields they need, as with `find`. The REST bulk update route (`PUT /<entity>/`) requires all the not-nullable fields in the body, so an `updateMany` rule used by that route must list them.

The `fields` list of a `find` rule also limits the write operations, which return the rows they change: the fields returned by `save`, `insert`, `updateMany` and `delete`, and the `where` clause of `updateMany` and `delete`, must be in the list. Otherwise a hidden field could be read back from the result of a write, or recovered with a filter such as `where.secret.like=a%` on a bulk update. In the example above, a user creating a page must select `id` and `title` only, e.g. `POST /pages?fields=id,title`. A field missing from the `find` list can still be written when the write rule allows it.

## Set Entity Fields from User Metadata

Defaults are used in database insert and are default fields added automatically populated from user metadata

Example:

```json title="Example JSON object"
{
  "defaults": {
    "userId": "X-PLATFORMATIC-USER-ID"
  }
}
```

When a new entity is created, the `userId` field is automatically populated with the value from the user's metadata.

## Programmatic Rules

For advanced use cases, rules can be defined programmatically with JavaScript functions instead of declarative checks. The `find`, `save` and `delete` operations accept an async function receiving `{ user, ctx, where }` which must return the `where` clause to apply, and `defaults` values can be async functions receiving `{ user, ctx, input }`.

In a Platformatic DB application, register programmatic rules from a plugin using `app.platformatic.addRulesForRoles`, which appends rules to the ones defined in the configuration file:

```js title="plugin.js"
/// <reference path="./global.d.ts" />

export default async function (app) {
  app.platformatic.addRulesForRoles([
    {
      role: 'user',
      entity: 'page',
      async find ({ user, ctx, where }) {
        return {
          ...where,
          userId: {
            eq: user['X-PLATFORMATIC-USER-ID']
          }
        }
      },
      async save ({ user, ctx, where }) {
        return {
          ...where,
          userId: {
            eq: user['X-PLATFORMATIC-USER-ID']
          }
        }
      },
      async delete ({ user, ctx, where }) {
        return {
          ...where,
          userId: {
            eq: user['X-PLATFORMATIC-USER-ID']
          }
        }
      },
      defaults: {
        userId: async function ({ user, ctx, input }) {
          return user['X-PLATFORMATIC-USER-ID']
        }
      }
    }
  ])
}
```

When building a service manually with `@platformatic/db-core`, the same rules can be passed directly to the `@platformatic/db-authorization` plugin:

```js
import auth from '@platformatic/db-authorization'

// In this example, the user role can only delete the pages edited before yesterday
app.register(auth, {
  jwt: {
    secret: 'supersecret'
  },
  roleKey: 'X-PLATFORMATIC-ROLE',
  anonymousRole: 'anonymous',
  rules: [{
    role: 'user',
    entity: 'page',
    find: true,
    save: true,
    async delete ({ user, ctx, where }) {
      return {
        ...where,
        editedAt: {
          lt: yesterday
        }
      }
    },
    defaults: {
      userId: 'X-PLATFORMATIC-USER-ID'
    }
  }]
})
```

## Access validation on `entity mapper` for plugins

To assert that a specific user with it's `role(s)` has the correct access rights to use entities on a Platformatic plugin the context should be passed to the `entity mapper` in order to verify its permissions like this:

To ensure that a specific user has the correct access rights to use entities within a Platformatic plugin, the user's context should be passed to the `entity mapper`. This integration allows the mapper to verify permissions based on the defined rules.


```js
//plugin.js

app.post('/', async (req, reply) => {
  const ctx = req.platformaticContext
  
  await app.platformatic.entities.movie.find({
    where: { /*...*/ },
    ctx
  })
})

```


## Skip authorization rules

In custom plugins, you can skip authorization rules on entities programmatically by setting the `skipAuth` flag to `true` or not passing a `ctx`.

```js
// this works even if the user's role doesn't have the `find` permission.
const result = await app.platformatic.entities.page.find({skipAuth: true, ...})
```

This has the same effect:

```js
// this works even if the user's role doesn't have the `find` permission
const result = await app.platformatic.entities.page.find() // no `ctx`
```

This is useful for custom plugins for which the authentication is not necessary, so there is no user role set when invoked.

:::info
Skip authorization is only applicable in custom plugins and cannot be used in automatically generated REST and GraphQL APIs.
:::

## Avoid repetition of the same rule multiple times

To prevent redundancy and repetition of rules, you can condense similar rules for multiple entities into a single rule entry. 


```js
 app.register(auth, {
    jwt: {
      secret: 'supersecret'
    },
    roleKey: 'X-PLATFORMATIC-ROLE',
    anonymousRole: 'anonymous',
    rules: [{
      role: 'anonymous',
      entities: ['category', 'page'],
      find: true,
      delete: false,
      save: false
    }]
})
```


