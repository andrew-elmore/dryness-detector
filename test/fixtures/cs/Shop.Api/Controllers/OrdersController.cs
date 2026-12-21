using System;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Shop.Api.Data;
using Shop.Api.Models;
using Shop.Api.Validation;

namespace Shop.Api.Controllers;

[ApiController]
[Route("api/orders")]
public class OrdersController : ControllerBase
{
    private readonly ShopDbContext _db;
    private readonly ILogger<OrdersController> _logger;

    public OrdersController(ShopDbContext db, ILogger<OrdersController> logger)
    {
        _db = db;
        _logger = logger;
    }

    private static OrderDto ToDto(Order order) => new OrderDto(order.Id, order.CustomerId, order.Status, order.Total);

    [HttpGet]
    public async Task<ActionResult<PageDto<OrderDto>>> List([FromQuery] string? status, [FromQuery] int limit = 20, [FromQuery] int offset = 0)
    {
        var orders = await _db.Orders
            .Where(order => status == null || order.Status == status)
            .OrderBy(order => order.Id)
            .Skip(offset)
            .Take(limit)
            .ToListAsync();
        return Ok(new PageDto<OrderDto>(orders.Select(ToDto).ToList(), limit, offset));
    }

    [HttpGet("{id}")]
    public async Task<ActionResult<OrderDto>> Get(int id)
    {
        var order = await _db.Orders.FirstOrDefaultAsync(item => item.Id == id);
        if (order == null)
        {
            return NotFound(new { error = "order not found" });
        }
        return Ok(ToDto(order));
    }

    [HttpPost]
    public async Task<ActionResult<OrderDto>> Create([FromBody] CreateOrderRequest request)
    {
        var problems = Validators.ValidateOrder(request);
        if (problems.Count > 0) return BadRequest(new { error = string.Join("; ", problems) });
        var order = new Order { CustomerId = request.CustomerId, Status = "new", CreatedAt = DateTime.UtcNow };
        order.Lines = request.Lines.Select(line => new OrderLine { Sku = line.Sku, Qty = line.Qty }).ToList();
        await using var transaction = await _db.Database.BeginTransactionAsync();
        _db.Orders.Add(order);
        await _db.SaveChangesAsync();
        await transaction.CommitAsync();
        return CreatedAtAction(nameof(Get), new { id = order.Id }, ToDto(order));
    }

    [HttpPatch("{id}")]
    public async Task<ActionResult<OrderDto>> Update(int id, [FromBody] UpdateOrderRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Status)) return BadRequest(new { error = "status is required" });
        var order = await _db.Orders.FirstOrDefaultAsync(item => item.Id == id);
        if (order == null) return NotFound(new { error = "order not found" });
        order.Status = request.Status;
        await _db.SaveChangesAsync();
        return Ok(ToDto(order));
    }

    [HttpDelete("{id}")]
    public async Task<IActionResult> Delete(int id)
    {
        try
        {
            var order = await _db.Orders.FirstAsync(item => item.Id == id);
            _db.Orders.Remove(order);
            await _db.SaveChangesAsync();
        }
        catch (Exception)
        {
        }
        return NoContent();
    }
}
