using System.Collections.Generic;
using Shop.Api.Models;

namespace Shop.Api.Validation;

public static class Validators
{
    public static List<string> ValidateOrder(CreateOrderRequest request)
    {
        var problems = new List<string>();
        if (request == null) return new List<string> { "body is required" };
        if (request.CustomerId <= 0) problems.Add("customerId must be positive");
        if (request.Lines == null || request.Lines.Count == 0) problems.Add("lines must not be empty");
        foreach (var line in request.Lines ?? new List<OrderLineDto>())
        {
            if (line.Qty <= 0) problems.Add($"qty of {line.Sku} must be positive");
        }
        return problems;
    }

    public static List<string> ValidateCustomer(CreateCustomerRequest request)
    {
        var problems = new List<string>();
        if (request == null) return new List<string> { "body is required" };
        if (string.IsNullOrWhiteSpace(request.Name)) problems.Add("name is required");
        if (string.IsNullOrWhiteSpace(request.Email) || !request.Email.Contains('@')) problems.Add("email is not valid");
        return problems;
    }
}
