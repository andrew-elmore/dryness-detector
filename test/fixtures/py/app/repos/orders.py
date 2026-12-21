from app.db import fetch_all, fetch_one, transaction


def list_orders(limit, offset, status=None):
    """Lists one page of orders, optionally only those with a status."""
    rows = fetch_all(
        "SELECT id, customer_id, status, total FROM orders ORDER BY id LIMIT %s OFFSET %s",
        (limit, offset),
    )
    return [row for row in rows if status is None or row["status"] == status]


def find_order(order_id):
    """Finds one order by id."""
    return fetch_one("SELECT id, customer_id, status, total FROM orders WHERE id = %s", (order_id,))


def insert_order(order):
    """Saves a new order and its lines in one transaction."""
    with transaction() as cur:
        cur.execute(
            "INSERT INTO orders (customer_id, status) VALUES (%s, 'new') RETURNING id",
            (order.customer_id,),
        )
        order_id = cur.fetchone()["id"]
        for line in order.lines:
            cur.execute(
                "INSERT INTO order_lines (order_id, sku, qty) VALUES (%s, %s, %s)",
                (order_id, line.sku, line.qty),
            )
        return {"id": order_id, "customer_id": order.customer_id, "status": "new", "total": 0}


def update_order(order_id, changes):
    """Changes the status of one order."""
    return fetch_one(
        "UPDATE orders SET status = %s WHERE id = %s RETURNING id, customer_id, status, total",
        (changes.status, order_id),
    )


def delete_order(order_id):
    """Deletes one order."""
    with transaction() as cur:
        cur.execute("DELETE FROM orders WHERE id = %s", (order_id,))
