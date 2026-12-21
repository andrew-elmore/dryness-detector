mod error;
mod handlers;
mod models;
mod repo;

use axum::routing::get;
use axum::Router;
use sqlx::postgres::PgPoolOptions;

#[tokio::main]
async fn main() {
    let url = std::env::var("DATABASE_URL").expect("DATABASE_URL is not set");
    let pool = PgPoolOptions::new().max_connections(5).connect(&url).await.expect("cannot reach the database");
    let app = Router::new()
        .route("/api/orders", get(handlers::orders::list_orders).post(handlers::orders::create_order))
        .route(
            "/api/orders/:id",
            get(handlers::orders::get_order)
                .patch(handlers::orders::update_order)
                .delete(handlers::orders::delete_order),
        )
        .route("/api/customers", get(handlers::customers::list_customers).post(handlers::customers::create_customer))
        .route("/api/customers/:id", get(handlers::customers::get_customer))
        .route("/api/invoices", get(handlers::invoices::list_invoices).post(handlers::invoices::create_invoice))
        .with_state(pool);
    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await.expect("cannot bind port 3000");
    axum::serve(listener, app).await.expect("server stopped");
}
