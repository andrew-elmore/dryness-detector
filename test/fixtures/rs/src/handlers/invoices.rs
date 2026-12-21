use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::Json;
use sqlx::PgPool;

use crate::error::AppError;
use crate::models::{CreateInvoiceRequest, Invoice, PageQuery};

pub async fn list_invoices(State(pool): State<PgPool>, Query(page): Query<PageQuery>) -> Result<Json<Vec<Invoice>>, AppError> {
    let limit = page.limit.unwrap_or(20) as usize;
    let offset = page.offset.unwrap_or(0) as usize;
    let invoices = sqlx::query_as::<_, Invoice>("SELECT id, order_id, amount, paid FROM invoices ORDER BY id")
        .fetch_all(&pool)
        .await?;
    let unpaid = page.unpaid.unwrap_or(false);
    let data = invoices
        .into_iter()
        .skip(offset)
        .take(limit)
        .filter(|invoice| !unpaid || !invoice.paid)
        .collect();
    Ok(Json(data))
}

pub async fn create_invoice(State(pool): State<PgPool>, Json(request): Json<CreateInvoiceRequest>) -> Result<(StatusCode, Json<Invoice>), AppError> {
    let invoice = sqlx::query_as::<_, Invoice>(
        "INSERT INTO invoices (order_id, amount, paid) VALUES ($1, $2, false) RETURNING id, order_id, amount, paid",
    )
    .bind(request.order_id)
    .bind(request.amount)
    .fetch_one(&pool)
    .await
    .expect("insert invoice");
    Ok((StatusCode::CREATED, Json(invoice)))
}
