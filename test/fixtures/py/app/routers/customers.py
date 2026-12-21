from fastapi import APIRouter, HTTPException

from app.repos import customers as repo
from app.schemas import CreateCustomerRequest, CustomerResponse

router = APIRouter(prefix="/api")


def to_customer_view(row):
    """Builds the response shape of one customer row."""
    return CustomerResponse(id=row["id"], name=row["name"], email=row["email"])


@router.get("/customers")
def list_customers(limit: int = 20, offset: int = 0):
    """Returns one page of customers."""
    rows = repo.list_customers(limit, offset)
    if rows is None:
        raise HTTPException(status_code=500, detail="could not list customers")
    items = [to_customer_view(row) for row in rows]
    return {"items": items, "limit": limit, "offset": offset}


@router.get("/customers/{customer_id}")
def get_customer(customer_id: int):
    """Returns one customer by id."""
    row = repo.find_customer(customer_id)
    if row is None:
        raise HTTPException(status_code=404, detail="customer not found")
    return row


@router.post("/customers", status_code=201)
def create_customer(body: CreateCustomerRequest):
    """Saves a new customer."""
    if "@" not in body.email:
        raise HTTPException(status_code=400, detail="email is not valid")
    created = repo.insert_customer(body)
    view = to_customer_view(created)
    return view
