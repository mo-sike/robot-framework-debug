from robot.libraries.BuiltIn import BuiltIn


def total_price(*prices):
    """Sum of prices, with tax."""
    total = 0
    for price in prices:
        total += _with_tax(price)
    return total


def _with_tax(price):
    taxed = price * 2
    return taxed


def checkout():
    BuiltIn().run_keyword("Pay")
