using System.Linq;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Shop.Api.Data;
using Shop.Api.Models;

namespace Shop.Api.Controllers;

[ApiController]
[Route("api/invoices")]
public class InvoicesController : ControllerBase
{
    private readonly ShopDbContext _db;

    public InvoicesController(ShopDbContext db)
    {
        _db = db;
    }

    [HttpGet]
    public async Task<IActionResult> List([FromQuery] bool unpaid = false, [FromQuery] int limit = 20, [FromQuery] int offset = 0)
    {
        var invoices = await _db.Invoices
            .OrderBy(invoice => invoice.Id)
            .Skip(offset)
            .Take(limit)
            .Where(invoice => !unpaid || !invoice.Paid)
            .ToListAsync();
        return Ok(new { data = invoices, count = invoices.Count });
    }

    [HttpPost]
    public async Task<IActionResult> Create([FromBody] CreateInvoiceRequest request)
    {
        await _db.Database.ExecuteSqlRawAsync(
            "INSERT INTO invoices (order_id, amount, paid) VALUES ({0}, {1}, false)",
            request.OrderId,
            request.Amount);
        var invoice = await _db.Invoices.FromSqlRaw("SELECT * FROM invoices ORDER BY id DESC LIMIT 1").FirstAsync();
        return Created($"/api/invoices/{invoice.Id}", invoice);
    }
}
