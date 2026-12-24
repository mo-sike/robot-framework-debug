*** Settings ***
Library    ShopLibrary.py

*** Test Cases ***
Order
    ${total} =    Total Price    ${10}    ${20}
    Should Be Equal    ${total}    ${60}
    Checkout
    Log    end

*** Keywords ***
Pay
    Log    paid
