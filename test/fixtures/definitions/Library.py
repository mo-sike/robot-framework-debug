from robot.api.deco import keyword

print("Libraries may print when they are imported")


class Library:
    def python_keyword(self, value=None):
        """Does *something*."""

    @keyword("Renamed In Python")
    def other(self):
        pass
