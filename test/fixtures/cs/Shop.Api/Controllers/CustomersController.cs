using System;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Shop.Api.Data;
using Shop.Api.Models;
using Shop.Api.Validation;

namespace Shop.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/customers")]
public class CustomersController : ControllerBase
{
    private readonly ShopDbContext _db;

    public CustomersController(ShopDbContext db)
    {
        _db = db;
    }

    private static CustomerDto ToDto(Customer customer) => new CustomerDto(customer.Id, customer.Name, customer.Email);

    [HttpGet("{id}")]
    public async Task<ActionResult<Customer>> Get(int id)
    {
        var customer = await _db.Customers.FirstOrDefaultAsync(item => item.Id == id);
        if (customer == null)
        {
            return NotFound(new { message = "customer not found" });
        }
        return Ok(customer);
    }

    [HttpPost]
    public async Task<ActionResult<CustomerDto>> Create([FromBody] CreateCustomerRequest request)
    {
        var problems = Validators.ValidateCustomer(request);
        if (problems.Count > 0) return BadRequest(new { error = string.Join("; ", problems) });
        var customer = new Customer { Name = request.Name, Email = request.Email, CreatedAt = DateTime.UtcNow };
        _db.Customers.Add(customer);
        await _db.SaveChangesAsync();
        return CreatedAtAction(nameof(Get), new { id = customer.Id }, ToDto(customer));
    }
}
