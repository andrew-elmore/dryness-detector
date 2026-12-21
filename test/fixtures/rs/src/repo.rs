use sqlx::PgPool;

use crate::models::{CreateCustomerRequest, CreateOrderRequest, Customer, Order};

pub async fn list_orders(pool: &PgPool, limit: i64, offset: i64) -> Result<Vec<Order>, sqlx::Error> {
    sqlx::query_as::<_, Order>("SELECT id, customer_id, status, total FROM orders ORDER BY id LIMIT $1 OFFSET $2")
        .bind(limit)
        .bind(offset)
        .fetch_all(pool)
        .await
}

pub async fn find_order(pool: &PgPool, id: i64) -> Result<Option<Order>, sqlx::Error> {
    sqlx::query_as::<_, Order>("SELECT id, customer_id, status, total FROM orders WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn insert_order(pool: &PgPool, request: &CreateOrderRequest) -> Result<Order, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let order = sqlx::query_as::<_, Order>(
        "INSERT INTO orders (customer_id, status) VALUES ($1, 'new') RETURNING id, customer_id, status, total",
    )
    .bind(request.customer_id)
    .fetch_one(&mut *tx)
    .await?;
    for line in &request.lines {
        sqlx::query("INSERT INTO order_lines (order_id, sku, qty) VALUES ($1, $2, $3)")
            .bind(order.id)
            .bind(&line.sku)
            .bind(line.qty)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(order)
}

pub async fn update_order(pool: &PgPool, id: i64, status: &str) -> Result<Option<Order>, sqlx::Error> {
    sqlx::query_as::<_, Order>("UPDATE orders SET status = $2 WHERE id = $1 RETURNING id, customer_id, status, total")
        .bind(id)
        .bind(status)
        .fetch_optional(pool)
        .await
}

pub async fn delete_order(pool: &PgPool, id: i64) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM orders WHERE id = $1").bind(id).execute(pool).await?;
    Ok(())
}

pub async fn list_customers(pool: &PgPool, limit: i64, offset: i64) -> Result<Vec<Customer>, sqlx::Error> {
    sqlx::query_as::<_, Customer>("SELECT id, name, email, password_hash FROM customers ORDER BY name LIMIT $1 OFFSET $2")
        .bind(limit)
        .bind(offset)
        .fetch_all(pool)
        .await
}

pub async fn find_customer(pool: &PgPool, id: i64) -> Result<Option<Customer>, sqlx::Error> {
    sqlx::query_as::<_, Customer>("SELECT id, name, email, password_hash FROM customers WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn insert_customer(pool: &PgPool, request: &CreateCustomerRequest) -> Result<Customer, sqlx::Error> {
    sqlx::query_as::<_, Customer>(
        "INSERT INTO customers (name, email, password_hash) VALUES ($1, $2, '') RETURNING id, name, email, password_hash",
    )
    .bind(&request.name)
    .bind(&request.email)
    .fetch_one(pool)
    .await
}
