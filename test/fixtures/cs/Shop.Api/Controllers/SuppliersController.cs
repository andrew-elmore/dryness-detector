using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Shop.Api.Data;
using Shop.Api.Models;

namespace Shop.Api.Controllers;

[ApiController]
[Route("api/suppliers")]
public class SuppliersController : ControllerBase
{
    private readonly ShopDbContext _db;

    public SuppliersController(ShopDbContext db)
    {
        _db = db;
    }

    private static SupplierDto ToDto(Supplier supplier) => new SupplierDto(supplier.Id, supplier.Name, supplier.Email);

    [HttpGet("{id}")]
    public async Task<ActionResult<SupplierDto>> Get(int id)
    {
        var supplier = await _db.Suppliers.FirstOrDefaultAsync(item => item.Id == id);
        if (supplier == null)
        {
            return NotFound(new { error = "supplier not found" });
        }
        return Ok(ToDto(supplier));
    }
}
