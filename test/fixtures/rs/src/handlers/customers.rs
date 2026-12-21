use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use sqlx::PgPool;

use crate::error::AppError;
use crate::models::{CreateCustomerRequest, Customer, CustomerView, PageQuery};
use crate::repo;

pub async fn list_customers(State(pool): State<PgPool>, Query(page): Query<PageQuery>) -> Result<Json<Vec<CustomerView>>, AppError> {
    let limit = page.limit.unwrap_or(20);
    let offset = page.offset.unwrap_or(0);
    let customers = repo::list_customers(&pool, limit, offset).await.map_err(AppError::from)?;
    let views = customers
        .into_iter()
        .map(CustomerView::from)
        .collect();
    Ok(Json(views))
}

pub async fn get_customer(State(pool): State<PgPool>, Path(id): Path<i64>) -> Result<Json<Customer>, AppError> {
    let customer = repo::find_customer(&pool, id).await.map_err(AppError::from)?;
    let customer = match customer {
        Some(customer) => customer,
        None => return Err(AppError::NotFound("customer".to_string())),
    };
    Ok(Json(customer))
}

pub async fn create_customer(State(pool): State<PgPool>, Json(request): Json<CreateCustomerRequest>) -> Result<(StatusCode, Json<CustomerView>), AppError> {
    if request.name.trim().is_empty() {
        return Err(AppError::Invalid("name is required".to_string()));
    }
    if !request.email.contains('@') {
        return Err(AppError::Invalid("email is not valid".to_string()));
    }
    let customer = repo::insert_customer(&pool, &request).await.map_err(AppError::from)?;
    Ok((StatusCode::CREATED, Json(CustomerView::from(customer))))
}
