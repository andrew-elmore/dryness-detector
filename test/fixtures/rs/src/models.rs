use serde::{Deserialize, Serialize};

#[derive(Debug, sqlx::FromRow)]
pub struct Order {
    pub id: i64,
    pub customer_id: i64,
    pub status: String,
    pub total: f64,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct Customer {
    pub id: i64,
    pub name: String,
    pub email: String,
    pub password_hash: String,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
pub struct Invoice {
    pub id: i64,
    pub order_id: i64,
    pub amount: f64,
    pub paid: bool,
}

#[derive(Debug, Deserialize)]
pub struct OrderLine {
    pub sku: String,
    pub qty: i32,
}

#[derive(Debug, Deserialize)]
pub struct CreateOrderRequest {
    pub customer_id: i64,
    pub lines: Vec<OrderLine>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateOrderRequest {
    pub status: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateCustomerRequest {
    pub name: String,
    pub email: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateInvoiceRequest {
    pub order_id: i64,
    pub amount: f64,
}

#[derive(Debug, Deserialize)]
pub struct PageQuery {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub status: Option<String>,
    pub unpaid: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct OrderView {
    pub id: i64,
    pub customer_id: i64,
    pub status: String,
    pub total: f64,
}

#[derive(Debug, Serialize)]
pub struct CustomerView {
    pub id: i64,
    pub name: String,
    pub email: String,
}

impl From<Order> for OrderView {
    fn from(order: Order) -> Self {
        OrderView { id: order.id, customer_id: order.customer_id, status: order.status, total: order.total }
    }
}

impl From<Customer> for CustomerView {
    fn from(customer: Customer) -> Self {
        CustomerView { id: customer.id, name: customer.name, email: customer.email }
    }
}
