using System.Collections.Generic;

namespace Shop.Api.Models;

public record OrderLineDto(string Sku, int Qty);

public record CreateOrderRequest(int CustomerId, List<OrderLineDto> Lines);

public record UpdateOrderRequest(string Status);

public record OrderDto(int Id, int CustomerId, string Status, decimal Total);

public record CreateCustomerRequest(string Name, string Email);

public record CustomerDto(int Id, string Name, string Email);

public record SupplierDto(int Id, string Name, string Email);

public record CreateInvoiceRequest(int OrderId, decimal Amount);

public record PageDto<T>(List<T> Items, int Limit, int Offset);
