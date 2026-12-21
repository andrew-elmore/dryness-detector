from app.db import fetch_all, fetch_one


def list_customers(limit, offset):
    """Lists one page of customers by name."""
    return fetch_all(
        "SELECT id, name, email FROM customers ORDER BY name LIMIT %s OFFSET %s",
        (limit, offset),
    )


def find_customer(customer_id):
    """Finds one customer by id."""
    return fetch_one(
        "SELECT id, name, email, password_hash FROM customers WHERE id = %s",
        (customer_id,),
    )


def insert_customer(customer):
    """Saves a new customer."""
    return fetch_one(
        "INSERT INTO customers (name, email) VALUES (%s, %s) RETURNING id, name, email",
        (customer.name, customer.email),
    )
