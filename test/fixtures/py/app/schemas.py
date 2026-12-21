from typing import List, Optional

from pydantic import BaseModel, Field


class OrderLine(BaseModel):
    sku: str
    qty: int = Field(gt=0)


class CreateOrderRequest(BaseModel):
    customer_id: int
    lines: List[OrderLine]


class UpdateOrderRequest(BaseModel):
    status: str


class OrderResponse(BaseModel):
    id: int
    customer_id: int
    status: str
    total: float


class CreateCustomerRequest(BaseModel):
    name: str = Field(min_length=1)
    email: str


class CustomerResponse(BaseModel):
    id: int
    name: str
    email: str


class Page(BaseModel):
    limit: int = 20
    offset: int = 0
    status: Optional[str] = None
