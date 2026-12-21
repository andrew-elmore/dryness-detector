from fastapi import FastAPI

from app.routers import customers, invoices, orders

app = FastAPI(title="shop")
app.include_router(orders.router)
app.include_router(customers.router)
app.include_router(invoices.router)
