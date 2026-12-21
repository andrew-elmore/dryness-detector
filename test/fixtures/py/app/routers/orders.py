from fastapi import APIRouter, HTTPException

from app.repos import orders as repo
from app.schemas import CreateOrderRequest, OrderResponse, UpdateOrderRequest

router = APIRouter(prefix="/api")


def to_order_view(row):
    """Builds the response shape of one order row."""
    return OrderResponse(
        id=row["id"],
        customer_id=row["customer_id"],
        status=row["status"],
        total=float(row["total"]),
    )


@router.get("/orders")
def list_orders(limit: int = 20, offset: int = 0, status: str = None):
    """Returns one page of orders, optionally only those with a status."""
    rows = repo.list_orders(limit, offset, status)
    if rows is None:
        raise HTTPException(status_code=500, detail="could not list orders")
    items = [to_order_view(row) for row in rows]
    return {"items": items, "limit": limit, "offset": offset}


@router.get("/orders/{order_id}")
def get_order(order_id: int):
    """Returns one order by id."""
    row = repo.find_order(order_id)
    if row is None:
        raise HTTPException(status_code=404, detail="order not found")
    view = to_order_view(row)
    return view


@router.post("/orders", status_code=201)
def create_order(body: CreateOrderRequest):
    """Saves a new order."""
    if not body.lines:
        raise HTTPException(status_code=400, detail="lines must not be empty")
    created = repo.insert_order(body)
    view = to_order_view(created)
    return view


@router.patch("/orders/{order_id}")
def update_order(order_id: int, body: UpdateOrderRequest):
    """Changes the status of one order."""
    if not body.status:
        raise HTTPException(status_code=400, detail="status is required")
    row = repo.update_order(order_id, body)
    view = to_order_view(row)
    return view


@router.delete("/orders/{order_id}", status_code=204)
def delete_order(order_id: int):
    """Deletes one order and ignores any error."""
    try:
        repo.delete_order(order_id)
    except Exception:
        pass
    return None
