from fastapi import APIRouter, Request

from app.db import connect

router = APIRouter(prefix="/api")


@router.get("/invoices")
def list_invoices(limit: int = 20, offset: int = 0, unpaid: bool = False):
    """Returns one page of invoices, optionally only unpaid ones."""
    with connect() as conn:
        cur = conn.cursor()
        cur.execute("SELECT id, order_id, amount, paid FROM invoices ORDER BY id")
        rows = cur.fetchall()
    page = rows[offset:offset + limit]
    data = [row for row in page if not unpaid or not row[3]]
    return {"data": data, "count": len(data)}


@router.post("/invoices", status_code=201)
async def create_invoice(request: Request):
    """Saves a new invoice from the raw request body."""
    body = await request.json()
    with connect() as conn:
        cur = conn.cursor()
        cur.execute(
            "INSERT INTO invoices (order_id, amount) VALUES (%s, %s) RETURNING id",
            (body["order_id"], body["amount"]),
        )
        invoice_id = cur.fetchone()[0]
    return {"id": invoice_id, "order_id": body["order_id"], "amount": body["amount"], "paid": False}
