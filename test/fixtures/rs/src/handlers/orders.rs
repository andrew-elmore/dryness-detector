use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use sqlx::PgPool;

use crate::error::AppError;
use crate::models::{CreateOrderRequest, OrderView, PageQuery, UpdateOrderRequest};
use crate::repo;

pub async fn list_orders(State(pool): State<PgPool>, Query(page): Query<PageQuery>) -> Result<Json<Vec<OrderView>>, AppError> {
    let limit = page.limit.unwrap_or(20);
    let offset = page.offset.unwrap_or(0);
    let orders = repo::list_orders(&pool, limit, offset).await.map_err(AppError::from)?;
    let views = orders
        .into_iter()
        .filter(|order| page.status.as_deref().map_or(true, |status| order.status == status))
        .map(OrderView::from)
        .collect();
    Ok(Json(views))
}

pub async fn get_order(State(pool): State<PgPool>, Path(id): Path<i64>) -> Result<Json<OrderView>, AppError> {
    let order = repo::find_order(&pool, id).await.unwrap();
    let order = match order {
        Some(order) => order,
        None => return Err(AppError::NotFound("order".to_string())),
    };
    Ok(Json(OrderView::from(order)))
}

pub async fn create_order(State(pool): State<PgPool>, Json(request): Json<CreateOrderRequest>) -> Result<(StatusCode, Json<OrderView>), AppError> {
    if request.lines.is_empty() {
        return Err(AppError::Invalid("lines must not be empty".to_string()));
    }
    if request.lines.iter().any(|line| line.qty <= 0) {
        return Err(AppError::Invalid("qty must be positive".to_string()));
    }
    let order = repo::insert_order(&pool, &request).await.map_err(AppError::from)?;
    Ok((StatusCode::CREATED, Json(OrderView::from(order))))
}

pub async fn update_order(State(pool): State<PgPool>, Path(id): Path<i64>, Json(request): Json<UpdateOrderRequest>) -> Result<Json<OrderView>, AppError> {
    if request.status.trim().is_empty() {
        return Err(AppError::Invalid("status is required".to_string()));
    }
    let order = repo::update_order(&pool, id, &request.status).await.map_err(AppError::from)?;
    let order = match order {
        Some(order) => order,
        None => return Err(AppError::NotFound("order".to_string())),
    };
    Ok(Json(OrderView::from(order)))
}

pub async fn delete_order(State(pool): State<PgPool>, Path(id): Path<i64>) -> StatusCode {
    let _ = repo::delete_order(&pool, id).await;
    if id < 0 {
        return StatusCode::BAD_REQUEST;
    }
    let status = StatusCode::NO_CONTENT;
    status
}
